import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { reviewOrigin, reviewStatus } from './git-review.js';
import type { Delivery } from '../../types/github-delivery.js';

export type GitHubApi = (endpoint:string, payload?:Record<string,unknown>)=>Promise<unknown>;
type Fields = Record<string,unknown>;
const obj = (v:unknown):Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
const str = (v:unknown) => typeof v === 'string' ? v : '';
const error = (message:string):never=>{ throw new Error(message); };
const items = (v:unknown) => Array.isArray(v) ? v.map(obj) : error('GitHub 响应不完整，请重新检查。');
const same = (a:unknown,b:string) => str(a).toLowerCase() === b.toLowerCase();
const limit = 4 * 1024 * 1024;

export function githubApi(signal?:AbortSignal):GitHubApi {
  const token = process.env.ICE_GITHUB_TOKEN?.trim();
  return async (endpoint, body) => {
    signal?.throwIfAborted();
    if (!endpoint.startsWith('/repos/') || endpoint.includes('..')) error('Invalid GitHub path');
    if (!token) {
      return new Promise((resolve,reject)=>{
        const cmd = execFile('gh',['api','--hostname','github.com',endpoint,...(body?['--method','POST','--input','-']:[])],
          {cwd:homedir(),env:{...process.env,GH_PROMPT_DISABLED:'1'},timeout:16000,windowsHide:true,signal,maxBuffer:limit},
          (err,stdout)=>{
            if (err) return reject(new Error(err.code==='ENOENT'
              ? '请安装并登录 GitHub CLI，或在服务端设置 ICE_GITHUB_TOKEN。'
              : 'GitHub CLI 请求失败，请检查授权、分支是否已推送和网络状态。'));
            try { resolve(JSON.parse(stdout)); } catch { reject(new Error('Invalid GitHub response')); }
          });
        cmd.stdin?.on('error',()=>{});
        cmd.stdin?.end(body?JSON.stringify(body):undefined);
      });
    }
    const timeout = AbortSignal.timeout(16000);
    const response = await fetch('https://api.github.com'+endpoint,{
      method:body?'POST':'GET',redirect:'error',signal:signal?AbortSignal.any([signal,timeout]):timeout,
      headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined,
    });
    if (!response.ok || !response.body) error('GitHub HTTP '+response.status+'。请检查权限及远端分支。');
    const reader=response.body!.getReader();
    const parts:Uint8Array[]=[];
    let bytes=0;
    try {
      while (true) {
        const next=await reader.read();
        if(next.done)break;
        bytes+=next.value.length;
        if(bytes>limit)error('GitHub response too large');
        parts.push(next.value);
      }
    } finally {await reader.cancel().catch(()=>{});}
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  };
}

export function summarizeChecks(runs:unknown, statuses:unknown, head:string) {
  const checks=obj(runs), legacy=obj(statuses);
  const list=items(checks.check_runs);
  const contexts=items(legacy.statuses);
  const complete=checks.total_count===list.length && legacy.total_count===contexts.length
    && legacy.sha===head && list.every(r=>r.head_sha===head);
  const details=[
    ...list.map(r=>({name:str(r.name),state:r.status==='completed' ? str(r.conclusion)||'unknown':'pending',
      summary:str(obj(r.output).title).slice(0,220)})),
    ...contexts.map(r=>({name:str(r.context),state:str(r.state),summary:str(r.description).slice(0,220)})),
  ];
  const failed=details.some(row=>['failure','error','cancelled','timed_out','action_required','startup_failure','stale'].includes(row.state));
  const good=details.every(row=>['success','neutral','skipped'].includes(row.state));
  const state=failed?'failure':!complete||!details.length?'unknown'
    : good ? details.some(row=>row.state==='success')?'success':'unknown' : 'pending';
  return {state,complete,details};
}

export async function readDelivery(root:string,api:GitHubApi=githubApi()):Promise<Delivery> {
  const status=await reviewStatus(root);
  const {branch,head}=status;
  if (!head || branch==='HEAD') error('请先切换到已提交的分支。');
  const repo=await reviewOrigin(root);
  const path='/repos/'+repo;
  const branchInfo=async (name:string)=>obj(await api(path+'/branches/'+encodeURIComponent(name)));
  const find=async()=>{
    const query=new URLSearchParams({head:repo.split('/')[0]+':'+branch,state:'open',per_page:'100'});
    return items(await api(path+'/pulls?'+query)).filter(pr=>{
      const src=obj(pr.head);
      return src.ref===branch && same(obj(src.repo).full_name,repo);
    });
  };
  const [info,remote,open]=await Promise.all([api(path),branchInfo(branch),find()]);
  if (!same(obj(info).full_name,repo) || remote.name!==branch) error('远端仓库或分支已变化。');
  if (open.length>1) error('该分支有多个 PR，请到 GitHub 确认目标分支。');
  const current=open[0];
  const base=current?str(obj(current.base).ref):str(obj(info).default_branch);
  if(!base || base===branch) error('请选择已推送的功能分支。');
  const baseHead=str(obj((await branchInfo(base)).commit).sha);
  const pushed=str(obj(remote.commit).sha);
  if (![baseHead,pushed].every(value=>/^[a-f0-9]{40,64}$/.test(value))) error('无法确认远端提交。');
  const number=current?.number;
  if(current && (!Number.isSafeInteger(number) || Number(number)<1 || obj(current.head).sha!==pushed)) {
    error('PR 正在更新，请刷新后重试。');
  }
  const [runs,statuses,feedback] = await Promise.all([
    api(path+'/commits/'+pushed+'/check-runs?per_page=100'),
    api(path+'/commits/'+pushed+'/status?per_page=100'),
    current?api(path+'/pulls/'+number+'/comments?sort=created&direction=desc&per_page=20'):[],
  ]);
  const ci=summarizeChecks(runs,statuses,pushed);
  const comments=items(feedback).map(r=>({path:str(r.path),line:Number(r.line)||null,
    text:str(r.body).slice(0,600),current:r.commit_id===pushed}));
  const [latest,origin,tip] = await Promise.all([reviewStatus(root),reviewOrigin(root),branchInfo(branch)]);
  if (latest.revision!==status.revision || origin!==repo || obj(tip.commit).sha!==pushed) {
    error('检查期间分支已更新，请刷新。');
  }
  const pr=current?{number:Number(number),title:str(current.title),url:'https://github.com/'+repo+'/pull/'+number,
    draft:current.draft===true}:null;
  const version=createHash('sha256').update(JSON.stringify([status.revision,repo,base,baseHead,pushed,number])).digest('hex');
  return {version,repo,head,branch,pushed,base,baseHead,pr,ci,comments,dirty:latest.files.length>0,
    matchesHead:head===pushed, verified:head===pushed && !latest.files.length && ci.state==='success'};
}

const creating=new Set<string>();
export async function createDraft(root:string, request:{version:string;title:string;body:string}, api:GitHubApi=githubApi()) {
  if (typeof request.title!=='string' || !request.title.trim() || request.title.length>200
      || typeof request.body!=='string' || request.body.length>30000) error('请填写合适的 PR 标题和说明。');
  if (creating.has(root)) error('已在创建 PR。');
  creating.add(root);
  try {
    const view=await readDelivery(root,api);
    if (view.version!==request.version || view.pr || !view.matchesHead || view.dirty || view.head===view.baseHead) {
      error('请确认改动已提交并推送，且没有现有 PR，然后刷新。');
    }
    let result:Fields;
    try {
      result=obj(await api('/repos/'+view.repo+'/pulls',{title:request.title.trim(),body:request.body,head:view.branch,base:view.base,draft:true}));
    } catch { throw new Error('未确认创建结果。请先刷新并检查 GitHub，避免重复创建。'); }
    if (!Number.isSafeInteger(result.number) || obj(result.head).sha!==view.head || obj(result.base).ref!==view.base) {
      error('请到 GitHub 核实已创建的 PR 和提交，不要重复提交。');
    }
    return {number:Number(result.number),head:view.head};
  } finally { creating.delete(root); }
}
