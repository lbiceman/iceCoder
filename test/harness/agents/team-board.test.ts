import { expect, it } from 'vitest';
import { TeamBoard } from '../../../src/harness/agents/team-board.js';

it('cannot replay an old parent claim after reopening and reclaiming the same branch', () => {
  const board = new TeamBoard();
  const call = (id:string,action:string) => board.handle('parent',
    {id,name:'agent_team',arguments:{action,job:'design',text:'deliver'}});
  for (const action of ['post','claim','finish','reopen']) expect(call(action,action).success).toBe(true);
  expect(call('replacement','claim').success).toBe(true);
  expect(call('claim','claim').error).toContain('Stale');
  expect(call('replacement','claim').success).toBe(true);
});

it('resumes a three-worker dependency chain after partial failure without redoing the other branches', () => {
  let board = new TeamBoard(), seq = 0;
  const call = (sender:string,action:string,job:string,extra={}) =>
    board.handle(sender,{id:String(++seq),name:'agent_team',arguments:{action,job,text:'receipt-'+job,...extra}});
  const jobs=['styles','content','layout'];
  for (const id of jobs) {
    call('parent','post',id);
    board.join(id,id);
    call(id,'claim',id);
    call(id,'finish',id);
  }
  call('parent','post','assemble',{depends_on:jobs});
  board.leave('styles',true);
  board.leave('layout',true);
  const saved = board.snapshot();
  board = new TeamBoard();
  board.begin(saved,true);
  expect(board.ready()).toEqual(['content']);
  expect(board.guidance()).toContain('inspect before retry=content');
  expect(board.guidance()).toContain('blocked=1');
  const list = (jobs?:string[])=> call('parent','list','',{jobs});
  expect(JSON.parse(list(['content']).output).jobs).toEqual([expect.objectContaining({
    id:'content',retry:{agent:'content',reason:'interrupted'}
  })]);
  expect(list(['unknown']).success).toBe(false);
  expect(list(['content']).output).not.toContain('receipt-styles');
  board.join('replacement','retry reviewed');
  expect(call('replacement','claim','content').success).toBe(true);
  call('replacement','finish','content',{text:'updated'});
  board.leave('replacement',true);
  expect(board.ready()).toEqual(['assemble']);
  const handoff = JSON.parse(call('parent','claim','assemble').output).handoff;
  expect(handoff.map((j:{summary:string})=>j.summary)).toEqual(['receipt-styles','updated','receipt-layout']);
  call('parent','finish','assemble');
  expect(board.guidance()).toBeUndefined();
});

it('rejects withdrawn delivery receipts and isolates a replacement worker mailbox', () => {
  const board = new TeamBoard();
  const run = (id:string, action:string, text='result') =>
    board.handle(action === 'post' || action === 'send' ? 'parent' : 'worker',
      {id,name:'agent_team',arguments:{action,job:'delivery',target:'worker',text}});
  board.join('worker','initial');
  const stale = board.mailbox('worker');
  run('post','post');
  run('claim','claim');
  expect(run('first','finish').success).toBe(true);
  expect(run('next','finish','revised').success).toBe(true);
  expect(run('first','finish').error).toContain('Stale');
  run('release','release');
  expect(run('next','finish','revised').error).toContain('Stale');
  board.leave('worker');
  board.join('worker','replacement');
  run('msg','send','new task');
  expect(stale.pending()).toBe(false);
  expect(stale.batch()).toBeUndefined();
  expect(board.mailbox('worker').batch()?.content).toContain('new task');
});

it('invalidates stale review receipts across a reopened dependency chain', () => {
  const board = new TeamBoard();
  const call = (id:string,action:string,job:string,fields={}) =>
    board.handle('parent',{id,name:'agent_team',arguments:{action,job,text:'evidence',...fields}});
  call('1','post','design');
  call('2','post','implement',{depends_on:['design']});
  call('3','claim','design');
  call('4','finish','design');
  board.requireReview();
  expect(JSON.parse(call('5','list','design').output).jobs[1].blockedBy).toEqual(['design']);
  expect(call('6','accept','design').success).toBe(true);
  expect(call('6','accept','design').success).toBe(true);
  expect(call('7','reopen','design').success).toBe(true);
  call('8','claim','design');
  call('9','finish','design');
  board.requireReview();
  expect(call('6','accept','design').error).toContain('Stale');
  expect(call('4','finish','design').error).toContain('Stale');
  expect(board.ready()).toEqual([]);
  expect(call('10','accept','design').success).toBe(true);
  expect(board.ready()).toEqual(['implement']);
});

it('preserves failed handoffs and validates every selected review before releasing jobs', () => {
  let board = new TeamBoard(), n = 0;
  const run = (action:string, job?:string, fields = {}, who = 'parent') =>
    board.handle(who,{id:String(++n),name:'agent_team',arguments:{action,job,text:'report',...fields}});
  for (const id of ['a','b']) run('post', id, {require_review:true});
  run('post','ship',{depends_on:['a','b']});
  board.join('worker','one');
  run('claim','a',{},'worker');
  run('finish','a',{},'worker');
  board.leave('worker',false,'retained');
  const snapshot = board.snapshot();
  board = new TeamBoard();
  board.begin(snapshot,true);
  board.join('next','two');
  expect(JSON.parse(run('claim','a',{},'next').output).retry).toEqual({agent:'worker',reason:'retained'});
  run('claim','b',{},'next');
  run('finish','a',{},'next');
  run('finish','b',{},'next');
  board.leave('next',true);
  expect(run('accept',undefined,{jobs:['a','missing']}).success).toBe(false);
  expect(JSON.parse(run('list').output).reviews).toEqual(['a','b']);
  expect(board.ready()).toEqual([]);
  expect(run('accept',undefined,{jobs:['a','b']}).success).toBe(true);
  expect(board.ready()).toEqual(['ship']);
});

it('persists independent review and hands off only accepted prerequisite results', () => {
  let board = new TeamBoard(), n = 0;
  function run(sender:string, action:string, job:string, fields = {}, id = String(++n)) {
    return board.handle(sender,{id,name:'agent_team',arguments:{action,job,text:'report',...fields}});
  }
  run('parent','post','build',{require_review:true});
  run('parent','post','test',{depends_on:['build']});
  expect(run('parent','claim','build').success).toBe(false);
  board.join('a','build');
  run('a','claim','build');
  run('a','finish','build',{text:'module.ts '+ 'x'.repeat(750)+' check migrations'});
  board.leave('a',true);
  const saved = board.snapshot();
  board = new TeamBoard();
  board.begin(saved,true);
  board.join('b','test');
  expect(board.ready()).toEqual([]);
  expect(run('b','accept','build').success).toBe(false);
  expect(run('b','claim','test').success).toBe(false);
  expect(run('parent','accept','build').success).toBe(true);
  const result = run('b','claim_next','',{},'claim-id');
  const {handoff} = JSON.parse(result.output);
  expect(handoff).toEqual([{job:'build',summary:expect.stringMatching(/^module\.ts x+…x+ check migrations$/)}]);
  expect(handoff[0].summary.length).toBe(400);
  run('b','release','test');
  expect(run('b','claim','test').success).toBe(true);
  expect(run('b','claim_next','',{},'claim-id').success).toBe(false);
  run('b','release','test');
  run('parent','reopen','build');
  expect(run('b','claim_next','',{},'claim-id').success).toBe(false);
  expect(run('parent','claim_next','').success).toBe(false);
});

it('retains stale reports for review and never releases dependent jobs before their prerequisites',()=>{
  let board = new TeamBoard(), n = 0;
  const run = (action:string,job:string,depends_on:string[]=[],sender='parent') =>
    board.handle(sender,{id:String(++n),name:'agent_team',arguments:{action,job,depends_on,text:'report'}}).success;
  for (const [job,dep] of [['read',''],['patch','read'],['check','patch']]) {
    expect(run('post',job,dep?[dep]:[])).toBe(true);
    if (job === 'check') break;
    expect(run('claim',job)).toBe(true);
    expect(run('finish',job)).toBe(true);
  }
  board.requireReview();
  const saved = board.snapshot();
  board = new TeamBoard();
  board.begin(saved,true);
  board.join('helper','verify');
  expect(board.ready()).toEqual([]);
  expect(run('claim','check')).toBe(false);
  expect(run('accept','patch')).toBe(false);
  expect(run('accept','read',[],'helper')).toBe(false);
  expect(run('accept','read')).toBe(true);
  expect(board.unfinished()).toEqual(['patch','check']);
  expect(run('accept','patch')).toBe(true);
  expect(board.ready()).toEqual(['check']);
  board.requireReview();
  expect(run('reopen','read')).toBe(true);
  expect(board.ready()).toEqual(['read']);
});

it('does not replay a prior workers claim after reassignment',()=>{
  const board = new TeamBoard();
  const call = (sender:string,action:string) => board.handle(sender,{name:'agent_team',id:action,
    arguments:{job:'build',action,text:'compile'}}).success;
  call('parent','post');
  board.join('child','one');
  expect(call('child','claim')).toBe(true);
  board.leave('child');
  expect(call('parent','claim')).toBe(true);
  board.join('child','two');
  expect(call('child','claim')).toBe(false);
});

it('restores dependency order without dead owners or duplicate acknowledgement',()=>{
  const b=new TeamBoard();
  b.join('worker','review');
  const run=(board:TeamBoard,who:string,action:string,job:string,dependencies:string[]=[])=>board.handle(who,{
    id:action+job,name:'agent_team',arguments:{action,job,text:'task '+job,depends_on:dependencies},
  });
  expect(run(b,'parent','post','downstream',['unknown']).success).toBe(false);
  run(b,'parent','post','source');
  run(b,'parent','post','follow',['source']);
  run(b,'worker','claim','source');
  const restored=new TeamBoard();
  restored.begin(JSON.parse(JSON.stringify(b.snapshot())),true);
  expect(run(restored,'parent','claim','follow').success).toBe(false);
  expect(run(restored,'parent','claim','source').success).toBe(true);
  expect(run(restored,'parent','finish','source').success).toBe(true);
  expect(run(restored,'parent','claim','follow').success).toBe(true);
  expect(restored.unfinished()).toEqual(['follow']);
  restored.begin(undefined,false);
  expect(restored.unfinished()).toEqual([]);
});

it('supports one owner, requeues unfinished jobs, and rejects a fabricated completion',()=>{
  const board = new TeamBoard();
  board.join('a','alpha');
  board.join('b','beta');
  const run = (who:string, action:string, text='') => board.handle(who,{id:who+action,name:'agent_team',arguments:{action,job:'api',text}});
  expect(run('parent','post','check api').success).toBe(true);
  expect(run('a','claim').success).toBe(true);
  expect(run('b','claim').success).toBe(false);
  expect(run('b','finish','fake').success).toBe(false);
  board.leave('a');
  expect(run('b','claim').success).toBe(true);
  expect(run('b','finish','tested').success).toBe(true);
  expect(run('parent','list').output).toContain('tested');
});
it('delivers peer updates once, after explicit acknowledgement only',()=>{
  const board = new TeamBoard();
  board.join('a','alpha');
  board.join('b','beta');
  const send = (id:string) => board.handle('a',{id,name:'agent_team',arguments:{action:'send',target:'b',text:'API changed'}});
  send('note'); send('note');
  const mailbox = board.mailbox('b');
  const pending = mailbox.batch()!;
  expect(mailbox.batch()?.content).toContain('API changed');
  send('second');
  pending.acknowledge(); pending.acknowledge();
  expect(board.unread('b')).toHaveLength(1);
  mailbox.batch()!.acknowledge();
  expect(mailbox.pending()).toBe(false);
  board.leave('b');
  expect(send('after').success).toBe(false);
});

it('keeps dependencies blocked through integration, restarts and rejected deliveries', () => {
  const board = new TeamBoard();
  let call = 0;
  function act(sender:string, action:string, job:string, depends_on:string[] = []) {
    return board.handle(sender,{id:String(++call),name:'agent_team',arguments:{action,job,depends_on,text:'changes'}}).success;
  }
  act('parent','post','a');
  act('parent','post','b',['a']);
  act('parent','post','c',['b']);
  for (const delivered of [false,true]) {
    board.join('worker','write');
    expect(act('worker','claim_next','')).toBe(true);
    expect(act('worker','finish','a')).toBe(true);
    board.detach('worker');
    expect(board.ready()).toEqual([]);
    expect(board.idle).toBe(false);
    const recovered = new TeamBoard();
    recovered.begin(JSON.parse(JSON.stringify(board.snapshot())),true);
    expect(recovered.ready()).toEqual(['a']);
    board.leave('worker',delivered);
    expect(board.ready()).toEqual([delivered?'b':'a']);
  }
  act('parent','claim','b');
  expect(act('parent','reopen','a')).toBe(false);
  act('parent','finish','b');
  act('parent','claim','c');
  act('parent','finish','c');
  expect(board.unfinished()).toEqual([]);
  expect(act('parent','reopen','a')).toBe(true);
  expect(board.unfinished()).toEqual(['a','b','c']);
  expect(board.ready()).toEqual(['a']);
});
