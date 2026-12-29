/** Deterministic fault injection. No model calls, shell commands or production data. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWithContextWindow } from '../src/harness/context-window-tier.js';
import { limitSummary } from '../src/harness/summary-budget.js';
import { estimateMessagesTokens, estimateStringTokens } from '../src/llm/token-estimator.js';
import type { UnifiedMessage } from '../src/llm/types.js';
import { buildMessagesForLlm } from '../src/harness/harness-api-messages.js';
import { TokenBudgetExhausted, TokenBudgetTracker } from '../src/harness/token-budget.js';
import { ChatOutbox } from '../src/public/js/chat-outbox.js';
import type { Delivery } from '../src/contracts/chat-delivery.js';
import { executeStopVerificationPlan } from '../src/harness/harness-stop-verification.js';
import { TaskState } from '../src/harness/task-state.js';
import { TeamBoard } from '../src/harness/agents/team-board.js';
import { verificationBatches } from '../src/harness/verification-batches.js';
import { buildVerificationPlan } from '../src/harness/verification-plan.js';
import { createVerificationRuntimeState, isVerificationFresh, sanitizeVerificationRuntimeState,
  type VerificationCommandProgress } from '../src/harness/verification-state.js';

/** Exercise overlapping reservations with independently tracked spending.
 * Costs here are exact by construction. This does not simulate provider drift. */
async function checkRunBudgets() {
  let admitted = 0, cancelled = 0, rejected = 0;
  const abort = new Error('simulated cancellation');
  for (let n = 0; n < 1000; n++) {
    const cap = 100 + n;
    const budget = new TokenBudgetTracker({totalBudget:cap});
    let spent = 0, reserved = 0;
    for (let wave = 0; wave < 3; wave++) {
      await Promise.all(Array.from({length:1 + (n + wave) % 12}, async (_, j) => {
        const messages: UnifiedMessage[] = [{role:'user',content:'hello'}];
        const input = 8 + (43 * j + 11 * n) % 137;
        const key = n + wave + j;
        budget.estimates.set(messages,input);
        try {
          await budget.request(messages,{tools:[],maxTokens:2 + (key * 31) % 750}, async limit => {
            reserved += input + limit;
            assert(limit > 0 && spent + reserved <= cap);
            await Promise.resolve();
            reserved -= input + limit;
            if (key % 6 === 0) throw abort;
            const output = Math.min(limit,1 + key % 53);
            spent += input + output;
            admitted++;
            return {content:'done',finishReason:'stop',usage:{provider:'offline',
              inputTokens:input,outputTokens:output,totalTokens:input + output}};
          });
        } catch (error) {
          if (error === abort) cancelled++;
          else if (error instanceof TokenBudgetExhausted) rejected++;
          else throw error;
        }
      }));
      assert.equal(reserved,0);
      assert.equal(budget.getTotalUsed(),spent);
      assert.equal(budget.getRemaining(),cap - spent);
    }
  }
  assert(admitted && cancelled && rejected);
  return {admitted,cancelled,rejected};
}

// Vary the parent's prompt, total run ceiling and sibling count. Exhaust
// all available child capacity concurrently, then consume the parent floor.
async function checkParentReserve() {
  let siblings = 0;
  for (let i = 0; i < 500; i++) {
    const cap = 2400 + i * 73;
    const prompt = 100 + (i * 1427) % 6400;
    const parent = new TokenBudgetTracker({totalBudget:cap});
    parent.recordUsage(150, 50);
    const floor = Math.floor(Math.min(cap / 3, (prompt + 512) * 2));
    const count = 2 + i % 7;
    const capacity = cap - 200 - floor;
    const spend = (budget:TokenBudgetTracker, amount:number) => {
      const messages:UnifiedMessage[] = [{role:'user',content:'verify'}];
      budget.estimates.set(messages,10);
      return budget.request(messages,{tools:[],maxTokens:amount-10},async limit=>{
        await Promise.resolve();
        return {content:'ok',finishReason:'stop',usage:{provider:'offline',
          inputTokens:10,outputTokens:limit,totalTokens:10+limit}};
      });
    };
    const calls = Array.from({length:count},()=>spend(parent.forWorker(prompt), Math.ceil(capacity/count)));
    assert.equal(parent.getRemaining(),floor);
    await assert.rejects(spend(parent.forWorker(prompt),100),TokenBudgetExhausted);
    await Promise.all(calls);
    assert.equal(parent.getRemaining(),floor);
    await spend(parent,floor);
    assert.equal(parent.getTotalUsed(),cap);
    siblings += count;
  }
  return {cases:500,siblings};
}

function checkRepeatedReads() {
  let cases = 0, before = 0, after = 0;
  for (const text of ['你好 新消息','Hello world','مرحبا بالعالم','動作確認用','Exemple de calcul']) {
    for (const name of ['read_skill','search_skills','grep','glob']) {
      for (const n of [120,180,240,390,480]) {
        const history: UnifiedMessage[] = [{role:'user',content:'Find the requested file.'}];
        const body = (text + '\n').repeat(n);
        for (const [index,content] of [body,body,body+'edited',body+'edited'].entries()) {
          const id = 'read-' + index;
          const tokens = estimateStringTokens(content);
          history.push({role:'assistant',content:'',toolCalls:[{id,name,arguments:{pattern:'log'}}]},
            {role:'tool',toolCallId:id,content,toolResultMeta:{toolName:name,success:true,strategy:'full',
              originalChars:content.length,injectedChars:content.length,originalTokens:tokens,injectedTokens:tokens}});
        }
        const saved = structuredClone(history);
        const wire = buildMessagesForLlm(history);
        assert.deepEqual(history,saved);
        assert.deepEqual(wire.map(m => m.toolCallId),history.map(m => m.toolCallId));
        assert.equal(wire[2].content,body);
        assert.equal(wire[6].content,body + 'edited');
        for (const i of [4,8]) assert(String(wire[i].content).length < 160);
        // Without confirmation of a complete successful read, retain all four results.
        const full = buildMessagesForLlm(history.map(({toolResultMeta,...message}) => message));
        before += estimateMessagesTokens(full);
        after += estimateMessagesTokens(wire);
        cases++;
      }
    }
  }
  assert(after < before);
  return {cases,before,after};
}

function checkSummaries() {
  let count = 0;
  for (const limit of [384,512,1024,1536]) {
    for (const filler of ['部署请确认','English · ','漢字あ한글','🧊🚧𠮷🚀','אבג;é']) {
      const text = filler.repeat(6000);
      for (let i = 0; i < 60; i++) {
        const failure = '  Failed: exit ' + (i+1) + ' 🚧，请复核';
        const rule = '- User excerpt: 不改配置 #' + i;
        const evidence = rule + '\n' + failure;
        const at = Math.floor(text.length * i / 60);
        const source = text.slice(0,at).replace(/[\uD800-\uDBFF]$/,'') + '\n' + evidence + '\n'
          + text.slice(at).replace(/^[\uDC00-\uDFFF]/,'');
        const result = limitSummary(source,limit / 8192,evidence);
        assert(result.includes(rule) && result.includes(failure));
        assert(!/[\uD800-\uDFFF]/u.test(result));
        assert(estimateStringTokens(result) <= limit);
        count++;
      }
    }
  }
  return count;
}

function checkReceipts() {
  let connections = 0, uploadBytes = 0, checkBytes = 0;
  for (let run = 0; run < 64; run++) {
    let stored = '';
    const tab = {
      getItem: () => stored,
      setItem: (_:string, value:string) => { assert(value.length <= 128 * 1024); stored = value; },
      removeItem: () => { stored = ''; },
    };
    let box = new ChatOutbox(64,tab);
    const packets: Delivery[] = [];
    for (let i = 0; i < 16; i++) {
      const session = 'group-' + run + '-session-' + i;
      box.subscribe(session,'server-A');
      const message = i % 2
        ? { content:'检查图片', images:['data:image/png;base64,' + 'z'.repeat(36000)] }
        : { content:'\\\n"🚧'.repeat(4300) };
      assert(box.enqueue(session,{type:'message',...message}));
      const packet = box.nextPacket(true);
      assert(packet?.type === 'message');
      uploadBytes += Buffer.byteLength(JSON.stringify(packet));
      assert(!stored.includes('data:image'));
      packets.push(packet);
      box.disconnect();
    }
    if (run % 2 === 0) box = new ChatOutbox(64,tab);
    for (const sent of packets.reverse()) {
      const {sessionId,deliveryId} = sent;
      box.subscribe(sessionId,run % 3 ? 'server-A' : 'server-B');
      const probe = box.nextPacket(true);
      assert.deepEqual(probe,{type:'delivery_check',deliveryId,sessionId,serverId:'server-A'});
      checkBytes += Buffer.byteLength(JSON.stringify(probe));
      assert(!box.nextPacket(true));
      assert(!box.acknowledge({sessionId:'wrong',deliveryId,state:'accepted'}));
      const state = run % 4 < 2 ? 'accepted' : 'uncertain';
      assert(box.acknowledge({sessionId,deliveryId,state}));
      assert(!box.nextPacket(true));
      if (state === 'uncertain') {
        const original = box.takeUncertain(sessionId,box.snapshot(sessionId).receiptOnly);
        if (run % 2) {
          assert.equal(original?.content,sent.content);
          assert.deepEqual(original?.images,sent.images);
        }
      }
      assert.equal(box.count(sessionId),0);
      connections++;
    }
    assert.equal(stored,'');
  }
  return {connections,uploadBytes,checkBytes};
}

const damage: ((rows:VerificationCommandProgress[], i:number) => void)[] = [
  (r,i) => { r[i].exitCode = 1; }, (r,i) => { r[i].evidenceRef = 'changed'; },
  (r,i) => { r[i].status = 'failed'; }, (r,i) => { r[i].commandIndex++; },
  (r,i) => { r[i].command += ' --skip'; }, (r,i) => { r[i].mutationVersion++; },
  (r,i) => { r[i].required = false; }, (r,i) => { r.splice(i,1); },
  (r,i) => { r.push(r[i]); }, (r,i) => { r[i].planFingerprint = 'wrong'; },
  (r,i) => { delete r[i].evidenceRef; }, (r,i) => { r.unshift(...r.splice(i ? i : 1,1)); },
];

async function checkBatches(root:string) {
  let valid = 0, rejected = 0;
  for (let n = 9; n <= 28; n++) {
    const commands = Array.from({length:n},(_,i) => 'cd "modules/r' + i + '" && npm test');
    const plan = buildVerificationPlan({source:'runtime_default',commands,workspaceRoot:root})!;
    const state = createVerificationRuntimeState();
    await writeFile(join(root,'source.ts'),'export const size = ' + n);
    await assert.rejects(executeStopVerificationPlan({
      plan, taskState:new TaskState('check'), verificationState:state, now:() => 0,
      onBatchComplete:async () => { throw Error('interrupted'); },
      async executeToolCall(tc) {
        return {classification:{kind:'foreground',command:String(tc.arguments.command),
          foregroundSuccess:true,exitCode:0},evidenceRef:tc.id,output:'done'};
      },
    }),/interrupted/);
    const raw = JSON.stringify(state);
    assert.equal(state.commandProgress.length,8);
    for (let i = 0; i < 8; i++) {
      for (const change of [...damage,null]) {
        const copy = JSON.parse(raw);
        change?.(copy.commandProgress,i);
        const batch = await verificationBatches(plan,sanitizeVerificationRuntimeState(copy));
        assert.equal(batch?.reusable.size,change ? 0 : 8);
        if (change) rejected++;
        else valid++;
      }
    }
  }
  return {valid,rejected};
}

async function checkContradictions(root:string) {
  let checked = 0;
  const exitCodes = [1,2,3,7,8,126,127,130,137,143,255,-1,-9,3221225477,9009,4100,64,65,75,90];
  for (const kind of ['foreground','background_completed'] as const) {
    for (let n = 1; n <= 10; n++) {
      const commands = Array.from({length:n},(_,i) => 'cd "packages/f' + i + '" && npm test');
      const plan = buildVerificationPlan({source:'user',commands,workspaceRoot:root})!;
      for (let idx = 0; idx < n; idx++) {
        for (const code of exitCodes) {
          const state = createVerificationRuntimeState();
          let call = 0;
          const result = await executeStopVerificationPlan({
            plan,taskState:new TaskState('check'),verificationState:state,
            async executeToolCall(tc) {
              return {classification:{kind,command:String(tc.arguments.command),foregroundSuccess:true,
                exitCode:call++ === idx ? code : 0},evidenceRef:tc.id,output:'ok'};
            },
          });
          assert(result.status === 'failed');
          assert.equal(result.exitCode,code);
          assert(!isVerificationFresh(state,plan.fingerprint));
          assert.equal(call,idx+1);
          checked++;
        }
      }
    }
  }
  return checked;
}

delete process.env.ICE_CONTEXT_WINDOW;
// Three independent branches feed a reviewed handoff. A partial delivery,
// process restart or lost worker must never release the dependent prematurely.
function checkTeamRecovery() {
  let fullTokens = 0, focusedTokens = 0, completed = 0;
  for (let n = 0; n < 96; n++) {
    let board = new TeamBoard(), seq = 0;
    const request = (sender:string, action:string, job:string, args:Record<string,unknown>={}) => {
      const result = board.handle(sender, {id:String(++seq),name:'agent_team',
        arguments:{action,job,text:job+' '+('说明 and evidence '.repeat(1+n%36)),...args}});
      assert(result.success, result.error);
      return JSON.parse(result.output);
    };
    const parts = ['a','b','c'], lost = parts[n%3];
    for (const part of parts) {
      board.join(part,'worker');
      request('parent','post',part,{require_review:true});
      request(part,'claim',part);
      request(part,'finish',part,{text:'result-'+part});
      if(part!==lost) board.leave(part,true);
      else if(n%2) board.leave(part,false,'retained');
    }
    request('parent','post','join',{depends_on:parts});
    const saved = JSON.parse(JSON.stringify(board.snapshot()));
    board = new TeamBoard();
    board.begin(saved,true);
    assert.deepEqual(board.ready(),[lost]);
    const focus = request('parent','list','',{jobs:[lost]});
    const all = request('parent','list','');
    assert.equal(focus.jobs[0].retry.reason,n%2?'retained':'interrupted');
    assert.deepEqual(focus.jobs,all.jobs.filter((j:{id:string}) => j.id === lost));
    fullTokens += estimateStringTokens(JSON.stringify(all));
    focusedTokens += estimateStringTokens(JSON.stringify(focus));
    request('parent','accept','',{jobs:parts.filter(p=>p!==lost),job:undefined});
    board.join('retry','replacement');
    request('retry','claim_next','');
    request('retry','finish',lost,{text:'rechecked'});
    board.leave('retry',true);
    assert.deepEqual(board.ready(),[]);
    request('parent','accept',lost);
    assert.deepEqual(board.ready(),['join']);
    const {handoff} = request('parent','claim','join');
    assert.deepEqual(handoff.map((r:{summary:string})=>r.summary),parts.map(p=>p===lost?'rechecked':'result-'+p));
    request('parent','finish','join');
    assert.deepEqual(board.unfinished(),[]);
    completed++;
  }
  assert(focusedTokens < fullTokens);
  return {completed,fullTokens,focusedTokens};
}

const root = await mkdtemp(join(tmpdir(),'ice-boundaries-'));
try {
  console.log(JSON.stringify({
    summaries:runWithContextWindow(8192,undefined,checkSummaries),
    budgets:await checkRunBudgets(),
    parentReserve:await checkParentReserve(),
    teamRecovery:checkTeamRecovery(),
    repeatedReads:checkRepeatedReads(),
    receipts:checkReceipts(),
    batches:await checkBatches(root),
    contradictions:await checkContradictions(root),
  }));
} finally {
  await rm(root,{recursive:true,force:true,maxRetries:5});
}
