import {it,expect} from 'vitest';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {githubRepository} from '../../src/tools/builtin/github-origin.js';
import {readReviewDecisions,checkPages,reviewPages} from '../../src/tools/builtin/github-delivery.js';

it('flags changed comments outside the first page and drifting aggregate CI status', async()=>{
  let reads = 0;
  const review = await reviewPages(async url => {
    const second = url.endsWith('page=2');
    const changed = ++reads > 2 && second;
    return Array.from({length:second?1:100},(_,i)=>({id:second?101:i+1,commit_id:'tip',body:changed?'new':'old'}));
  }, '/comments','tip');
  expect(review.commentsPartial).toBe(true);
  for(const changed of [0,2,3,4]){
    let count=0;
    const status = await checkPages(async url=>({
      sha:'tip',total_count:2,state:++count===changed?'pending':'success',
      statuses:[{context:url.endsWith('page=2')?'test':'lint',state:'success'}],
    }),'/status?per_page=1','statuses','tip');
    expect(status.total_count).toBe(changed ? -1 : 2);
  }
});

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

it('does not certify a moving review even if all IDs on all pages stay the same',async()=>{
  for(const changed of [0,1,2]){
    let reads=0;
    const result=await readReviewDecisions(async url=>{
      const page=Number(new URL(url,'https://fixture.invalid').searchParams.get('page'));
      const moved=reads++>=2 && changed===page;
      return Array.from({length:page===1?100:1},(_,i)=>({
        id:page*100+i,state:moved?'CHANGES_REQUESTED':'APPROVED',commit_id:'head',user:{login:'owner'},
      }));
    },'/reviews','head');
    expect(result.partial).toBe(changed!==0);
  }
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
