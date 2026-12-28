import { expect, it } from 'vitest';
import { TeamBoard } from '../../../src/harness/agents/team-board.js';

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
  run('a','finish','build',{text:'module.ts '+ 'x'.repeat(750)});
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
  expect(handoff).toEqual([{job:'build',summary:expect.stringMatching(/^module.ts .*…$/)}]);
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
