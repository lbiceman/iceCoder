import {it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {githubRepository} from '../../src/tools/builtin/github-origin.js';
import {readReviewDecisions} from '../../src/tools/builtin/github-delivery.js';

it('recognizes explicit GitHub SSH aliases without guessing from host names',async()=>{
  const dir = mkdtempSync(join(tmpdir(),'ice-origin-'));
  const file = join(dir,'config');
  try {
    writeFileSync(file,'Host work extra\n  HostName github.com\nHost github-copy\n HostName elsewhere.example');
    expect(await githubRepository('git@work:alice/demo.git',file)).toBe('alice/demo');
    expect(await githubRepository('ssh://git@extra/alice/demo.git',file)).toBe('alice/demo');
    expect(await githubRepository('git@github-copy:alice/demo.git',file)).toBeUndefined();
    writeFileSync(file,'Include config.d/*\nHost work\n HostName github.com');
    expect(await githubRepository('git@work:alice/demo.git',file)).toBeUndefined();
  } finally { rmSync(dir,{force:true,recursive:true}); }
});

it('keeps the current decision per reviewer and flags missing or overlapping feedback',async()=>{
  const review = (id:number,login:string,state:string,commit_id='head')=>({id,user:{login},state,commit_id,body:'feedback'});
  const rows = [review(1,'Amy','APPROVED'),review(2,'amy','CHANGES_REQUESTED'),
    review(3,'amy','COMMENTED'),review(4,'bob','APPROVED'),review(5,'bob','DISMISSED'),
    review(6,'amy','APPROVED','previous')];
  const result = await readReviewDecisions(async()=>rows,'/reviews','head');
  expect(result).toEqual({partial:false,decisions:[{author:'amy',state:'changes_requested',text:'feedback'}]});
  expect((await readReviewDecisions(async()=>[...rows,rows[1]],'/reviews','head')).partial).toBe(true);
  expect((await readReviewDecisions(async()=>{throw Error('offline')},'/reviews','head')).partial).toBe(true);
  const stale = review(9,'Lee','CHANGES_REQUESTED','earlier');
  const decisions = (...updates:typeof stale[]) => readReviewDecisions(async()=>[stale,...updates],'/reviews','head');
  expect((await decisions()).decisions[0].state).toBe('changes_requested');
  expect((await decisions(review(10,'Lee','APPROVED'))).decisions[0].state).toBe('approved');
  expect((await decisions(review(11,'Lee','UNKNOWN'))).partial).toBe(true);
});
