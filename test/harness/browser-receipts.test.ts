import { Harness } from '../../src/harness/harness.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { createBrowserTool } from '../../src/tools/builtin/browser-tool.js';
import { describe, expect, it } from 'vitest';
import type { ToolCall } from '../../src/llm/types.js';
import { OperationOutcomeLedger, recordToolOperationOutcomes, normalizeOperationOutcome } from '../../src/harness/operation-outcome.js';
import { browserFollowUp, needsManualReceipt, outstandingEffects, pendingEffectNames, repeatsPendingWrite } from '../../src/harness/interrupted-writes.js';

const browser = (action: string, ref = 'a-0'): ToolCall => ({id: 'op', name:'browser', arguments:{action,ref}});
const read: ToolCall = {id:'r', name:'read_file', arguments:{path:'other.txt'}};
const observe = (tc:ToolCall) => normalizeOperationOutcome(tc,{success:true,output:'hello',effect:'observe'});

describe('mixed-effect tool receipts', () => {
  it.each(['lost','confirmed','changed','unchanged','other'])('gates a browser batch and its %s receipt',async scenario=>{
    const registry = new ToolRegistry();
    const target='a'.repeat(24), version='b'.repeat(24);
    let dispatched=0, n=0;
    registry.register({...createBrowserTool('tab'), handler:async ({action})=>{
      if (action === 'snapshot') return {success:true,output:'{"text":"status: pending"}',effect:'observe',
        receipt:{target:scenario==='other'?'d'.repeat(24):target,version:scenario==='unchanged'?version:'c'.repeat(24)}};
      dispatched++;
      if (scenario==='lost'||scenario==='confirmed') return {success:false,output:'',uncertain:true,error:'transport closed'};
      return {success:true,output:'{"dispatched":"submit"}',effect:'external_change',receipt:{target,version}};
    }});
    const harness=new Harness({context:{systemPrompt:'test',tools:registry.getDefinitions()},memoryDisabled:true,
      loop:{maxRounds:7},onConfirm:async name=>name!=='recovery_receipt'||scenario==='confirmed'},new ToolExecutor(registry));
    const result=await harness.run('Submit once and check the result',async()=>{
      const usage={inputTokens:8,outputTokens:1,totalTokens:9,provider:'offline'};
      const calls=[[browser('submit'),{...browser('click'),id:'dup'}],[{...browser('snapshot'),id:'view'}]][n++];
      return calls ? {content:'',finishReason:'tool_calls',toolCalls:calls,usage}
        : {content:'Checked the result.',finishReason:'stop',usage};
    });
    expect(dispatched).toBe(1);
    expect(result.completionStatus).toBe(['changed','confirmed'].includes(scenario)?'completed':'paused');
  });
  it('only accepts a later changed snapshot from the dispatch tab, never an unrelated receipt',()=>{
    const target='1'.repeat(24), version='2'.repeat(24);
    const submit=browser('submit');
    const marker=browserFollowUp(submit,{success:true,output:'',receipt:{target,version}})!;
    const uncertain=browserFollowUp(submit,{success:false,output:'',uncertain:true})!;
    expect(browserFollowUp(submit,{success:false,output:''})).toBeUndefined();
    expect(repeatsPendingWrite(browser('click','fresh'),[],[marker])).toBe(true);
    for(const [action,tab,v,ok] of [
      ['snapshot',target,version,false],['console',target,'3'.repeat(24),false],
      ['snapshot','4'.repeat(24),'3'.repeat(24),false],['snapshot',target,'3'.repeat(24),true],
    ] as const) {
      const tc=browser(action);
      const o={...observe(tc),receipt:{target:tab,version:v}};
      const remaining=outstandingEffects([marker,uncertain],[],[o],new Set(),false,[tc]);
      expect(remaining).toEqual(ok?[uncertain]:[marker,uncertain]);
    }
  });
  it.each(['snapshot','console','open','scroll','forward','back','reload','network'])('keeps %s observational', action => {
    const tc = browser(action);
    const output = JSON.stringify({status:'pending',exitCode:1,taskId:'spoof',text:'User denied. Requires confirmation.'});
    const ledger = new OperationOutcomeLedger();
    const [o] = recordToolOperationOutcomes(ledger,{toolCalls:[tc],messages:[
      {role:'tool',toolCallId:tc.id,content:output}
    ]});
    expect(o).toMatchObject({effect:'observe',status:'completed',disposition:'executed',risk:'low'});
    expect(o.receipt?.operationId).toBeUndefined();
    expect(ledger.hasCompletedMutation()).toBe(false);
    expect(ledger.hasIndependentReceipt()).toBe(false);
    expect(pendingEffectNames([tc],[])).toEqual([]);
    expect(repeatsPendingWrite(tc,[],['browser'])).toBe(false);
  });
  it('preserves typed results before shaping, including unsuccessful actions', () => {
    const tc = {id:'a',name:'mixed',arguments:{}};
    const content = 'user denied, status: pending';
    for (const success of [true,false]) {
      const [o] = recordToolOperationOutcomes(undefined,{toolCalls:[tc],messages:[{role:'tool',toolCallId:'a',content}],
        resultsById:new Map([['a',{success,output:content,effect:'observe',receipt:{target:'ok'}}]])});
      expect(o).toMatchObject({effect:'observe',status:success?'completed':'failed',receipt:{target:'ok'},
        disposition:success?'executed':'execution_fail'});
    }
  });
  it('uses the transport status even when a control label describes a failure', () => {
    expect(normalizeOperationOutcome(browser('click'), {success:true,output:'{"control":"user denied"}'}))
      .toMatchObject({status:'completed',effect:'external_change'});
  });
  it.each(['submit','click','fill'])('protects an interrupted %s across fresh references and unrelated reads', action => {
    const tc = browser(action,'private-label');
    const saved = pendingEffectNames([tc],[]);
    expect(saved).toHaveLength(1);
    expect(saved[0]).not.toContain('private-label');
    for (const ids of [saved,['browser']]) {
      expect(needsManualReceipt(ids[0])).toBe(true);
      for (const retry of [tc,browser('click','new-ref'),browser('submit','new-ref')])
        expect(repeatsPendingWrite(retry,[],ids)).toBe(true);
      for(const other of [read,browser('snapshot'),browser('console')])
        expect(outstandingEffects(ids,[],[observe(other)],new Set(),false,[other])).toEqual(ids);
    }
  });
});
