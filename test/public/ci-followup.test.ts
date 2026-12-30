import { expect, it } from 'vitest';
import { followup, forgetFailures, trackFailures, deliveryEvidence, checkLink } from '../../src/public/js/models/ci-followup.ts';
import type { Delivery } from '../../src/types/github-delivery.ts';

it('rechecks the same CI provider and PR, including after a new commit', () => {
  const check = {name:'build',source:'check:runner',state:'failure',summary:''};
  expect(checkLink('org/repo',{...check,runId:42})).toBe('https://github.com/org/repo/runs/42');
  expect(checkLink('org/..',{...check,runId:42})).toBeUndefined();
  expect(checkLink('org/repo',{...check,runId:-2})).toBeUndefined();
  const before:Delivery = {version:'one',repo:'org/repo',head:'a',branch:'feature',base:'main',baseHead:'base',
    pr:{number:2,draft:false,url:'',title:''},pushed:'a',dirty:false,matchesHead:true,verified:false,comments:[],
    ci:{state:'failure',complete:true,details:[check]}};
  trackFailures('one',before);
  const payload=deliveryEvidence({...before,comments:[{current:true,path:'x.ts',line:4,text:'test edge cases'}],
    reviews:{partial:true,decisions:[{author:'dev',state:'changes_requested',text:'check input'}]},
    annotations:Array(100).fill({check:'build',path:'x.ts',line:3,message:'x'.repeat(9000)})});
  expect(payload.length).toBeLessThan(8000);
  expect(JSON.parse(payload)).toMatchObject({failed:[{name:'build'}],partial:true,requests:[{author:'dev'}],
    comments:[{text:'test edge cases'}],omitted:{annotations:expect.any(Number)}});
  expect(followup('two',before)).toBeUndefined();
  expect(followup('one',{...before,branch:'different'})).toBeUndefined();
  expect(followup('one',{...before,pr:null})).toBeUndefined();
  const success = {...check,state:'success'};
  const after:Delivery = {...before,head:'b',pushed:'b',verified:true,ci:{state:'success',complete:true,details:[success]}};
  for (const details of [[],[success,success],[{...success,source:'status'}],[{...success,state:'skipped'}]]) {
    expect(followup('one',{...after,ci:{...after.ci,details}})?.passed).toBe(false);
  }
  for (const override of [{head:'c'},{dirty:true},{verified:false},{ci:{...after.ci,complete:false}}]) {
    expect(followup('one',{...after,...override})?.passed).toBe(false);
  }
  expect(followup('one',after)).toMatchObject({total:1,unresolved:[],passed:true});
  forgetFailures('one',after);
  expect(followup('one',after)).toBeUndefined();
});
