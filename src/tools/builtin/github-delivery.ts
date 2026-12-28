import { GitWorkspaceError, type GitMessageCode } from './git-review-errors.js';
import { withStoreClaim } from '../../core/process-claims.js';
import { beginWorkspaceOperation } from '../../core/workspace-coordinator.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { reviewOrigin, reviewStatus } from './git-review.js';
import type { Delivery } from '../../types/github-delivery.js';

export type GitHubApi = (endpoint:string, payload?:Record<string,unknown>)=>Promise<unknown>;
type Fields = Record<string,unknown>;
const obj = (v:unknown):Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
const str = (v:unknown) => typeof v === 'string' ? v : '';
const error = (code: GitMessageCode): never => { throw new GitWorkspaceError(code); };
const items = (v:unknown) => Array.isArray(v) ? v.map(obj) : error('github_response');
const same = (a:unknown,b:string) => str(a).toLowerCase() === b.toLowerCase();
const limit = 4 * 1024 * 1024;

export function githubApi(signal?:AbortSignal):GitHubApi {
  const token = process.env.ICE_GITHUB_TOKEN?.trim();
  return async (endpoint, body) => {
    signal?.throwIfAborted();
    if (!endpoint.startsWith('/repos/') || endpoint.includes('..')) error('github_path');
    if (!token) {
      return new Promise((resolve,reject)=>{
        const cmd = execFile('gh',['api','--hostname','github.com',endpoint,...(body?['--method','POST','--input','-']:[])],
          {cwd:homedir(),env:{...process.env,GH_PROMPT_DISABLED:'1'},timeout:16000,windowsHide:true,signal,maxBuffer:limit},
          (err,stdout)=>{
            if (err) return reject(new GitWorkspaceError(err.code === 'ENOENT' ? 'gh_missing' : 'gh_failed'));
            try { resolve(JSON.parse(stdout)); } catch { reject(new GitWorkspaceError('github_response')); }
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
    if (!response.ok || !response.body) throw new GitWorkspaceError('github_http', { status: response.status });
    const reader=response.body!.getReader();
    const parts:Uint8Array[]=[];
    let bytes=0;
    try {
      while (true) {
        const next=await reader.read();
        if(next.done)break;
        bytes+=next.value.length;
        if(bytes>limit)error('github_limit');
        parts.push(next.value);
      }
    } finally {await reader.cancel().catch(()=>{});}
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  };
}

/** Pin every page to the same commit. A moving or duplicated page must never
 * turn a partially observed build green. Bound latency and data volume. */
async function checkPages(api: GitHubApi, url: string, key: 'check_runs' | 'statuses', head: string) {
  const first = obj(await api(url));
  const rows = items(first[key]);
  const total = typeof first.total_count === 'number' ? first.total_count : -1;
  const identity = (r: Fields) => key === 'check_runs'
    ? (r.id == null ? '' : String(r.id)) : str(r.context).trim().toLowerCase();
  const seen = new Set(rows.map(identity));
  const partial = () => ({...first, total_count: -1, [key]: rows});
  if (seen.size !== rows.length || !Number.isSafeInteger(total) || total < rows.length) return partial();
  if (total === rows.length) return first;
  if (seen.has('')) return partial();
  const snapshot = (batch:Fields[]) => JSON.stringify(batch.map(r => [identity(r),r.head_sha,r.status,r.state,r.conclusion]));
  const pages = [{url, snapshot:snapshot(rows)}];
  for (let page = 2; page <= 10 && rows.length < total; page++) {
    const part = obj(await api(url + '&page=' + page));
    if (part.total_count !== total || (key === 'statuses' && part.sha !== head)) return partial();
    const batch = items(part[key]);
    if (!batch.length) return partial();
    pages.push({url:url + '&page=' + page, snapshot:snapshot(batch)});
    for (const row of batch) {
      const id = identity(row);
      if (!id || seen.has(id)) return partial();
      seen.add(id);
      rows.push(row);
    }
  }
  if (total !== rows.length) return partial();
  // Jobs on any page may complete or restart while reading the other pages.
  for (const page of pages) {
    const again = obj(await api(page.url));
    if (again.total_count !== total || (key === 'statuses' && again.sha !== head) ||
        page.snapshot !== snapshot(items(again[key]))) return partial();
  }
  return {...first, [key]:rows};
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
  const failed=legacy.state==='failure' || legacy.state==='error'
    || details.some(row=>['failure','error','cancelled','timed_out','action_required','startup_failure','stale'].includes(row.state));
  const good=details.every(row=>['success','neutral','skipped'].includes(row.state));
  // A pending aggregate with no status contexts is common for Checks-only
  // repositories. With contexts it blocks success even if one page is stale.
  const aggregate = contexts.length ? legacy.state : undefined;
  const state=failed?'failure':!complete||!details.length?'unknown'
    : aggregate==='pending' ? 'pending'
    : aggregate!=null && aggregate!=='success' ? 'unknown'
    : good ? details.some(row=>row.state==='success')?'success':'unknown' : 'pending';
  return {state,complete,details};
}

/** Reviews are a movable list. Keep the newest entries and flag a shifted or truncated page. */
async function reviewPages(api: GitHubApi, url: string, head: string) {
  const seen = new Set<string>();
  const comments: Delivery['comments'] = [];
  let commentsPartial = false;
  for (let page = 1; page <= 5; page++) {
    let batch: Fields[];
    try {
      batch = items(await api(url + '?sort=created&direction=desc&per_page=100&page=' + page));
    } catch {
      commentsPartial = true;
      break;
    }
    for (const row of batch) {
      const id = String(row.id ?? '');
      if (id && seen.has(id)) { commentsPartial = true; continue; }
      if (id) seen.add(id);
      comments.push({ path: str(row.path).slice(0, 500), line: Number(row.line) || null,
        text: str(row.body).slice(0, 600), current: row.commit_id === head });
    }
    if (batch.length < 100) break;
    if (page === 5) commentsPartial = true;
  }
  return { comments, commentsPartial };
}

/** GitHub returns reviews in chronological order. A comment alone does not cancel a requested change. */
export async function readReviewDecisions(api: GitHubApi, url: string, head: string): Promise<NonNullable<Delivery['reviews']>> {
  const byAuthor = new Map<string, NonNullable<Delivery['reviews']>['decisions'][number]>();
  const seen = new Set<number>();
  let partial = false;
  for (let page = 1; page <= 5; page++) {
    let batch: Fields[];
    try { batch = items(await api(url + '?per_page=100&page=' + page)); }
    catch { partial = true; break; }
    for (const review of batch) {
      const id = Number(review.id);
      const author = str(obj(review.user).login);
      if (!author || !Number.isSafeInteger(id) || id <= 0 || seen.has(id)) { partial = true; continue; }
      seen.add(id);
      if (review.commit_id !== head) continue;
      const key = author.toLowerCase();
      const state = str(review.state).toLowerCase();
      if (state === 'dismissed') byAuthor.delete(key);
      if (state === 'approved' || state === 'changes_requested') {
        byAuthor.set(key,{author,state,text:str(review.body).slice(0,600)});
      }
    }
    if (batch.length < 100) break;
    if (page === 5) partial = true;
  }
  return { partial, decisions:[...byAuthor.values()] };
}

/** Diagnostic excerpts are optional, untrusted and never count toward a CI pass. */
async function failedAnnotations(api: GitHubApi, repoPath: string, runs: unknown, head: string) {
  const failed = items(obj(runs).check_runs).filter(row => row.head_sha === head &&
    row.status === 'completed' && !['success','skipped','neutral'].includes(str(row.conclusion)) &&
    Number(obj(row.output).annotations_count) > 0);
  let annotationsPartial = failed.length > 4;
  const groups = await Promise.all(failed.slice(0, 4).map(async row => {
    try {
      if (!Number.isSafeInteger(row.id) || Number(row.id) < 1) throw Error('invalid check id');
      const batch = items(await api(repoPath + '/check-runs/' + row.id + '/annotations?per_page=50'));
      const failures = batch.filter(a => a.annotation_level === 'failure');
      const selected = (failures.length ? failures : batch).slice(0, 5);
      if (Number(obj(row.output).annotations_count) > selected.length) annotationsPartial = true;
      return selected.map(a => ({
        check: str(row.name).slice(0, 100), path: str(a.path).slice(0, 400),
        line: Number(a.start_line) || null, message: str(a.message).slice(0, 420),
      }));
    } catch {
      annotationsPartial = true;
      return [];
    }
  }));
  return { annotations: groups.flat(), annotationsPartial };
}

export async function readDelivery(root:string,api:GitHubApi=githubApi()):Promise<Delivery> {
  const status=await reviewStatus(root);
  const {branch,head}=status;
  if (!head || branch==='HEAD') error('detached');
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
  if (!same(obj(info).full_name,repo) || remote.name!==branch) error('remote_changed');
  if (open.length>1) error('multiple_prs');
  const current=open[0];
  const base=current?str(obj(current.base).ref):str(obj(info).default_branch);
  if(!base || base===branch) error('feature_branch');
  const baseHead=str(obj((await branchInfo(base)).commit).sha);
  const pushed=str(obj(remote.commit).sha);
  if (![baseHead,pushed].every(value=>/^[a-f0-9]{40,64}$/.test(value))) error('unknown_remote_commit');
  const number=current?.number;
  if(current && (!Number.isSafeInteger(number) || Number(number)<1 || obj(current.head).sha!==pushed)) {
    error('updating_pr');
  }
  const [runs,statuses,feedback,reviews] = await Promise.all([
    checkPages(api,path+'/commits/'+pushed+'/check-runs?per_page=100','check_runs',pushed),
    checkPages(api,path+'/commits/'+pushed+'/status?per_page=100','statuses',pushed),
    current ? reviewPages(api, path+'/pulls/'+number+'/comments', pushed) : { comments: [] },
    current ? readReviewDecisions(api, path+'/pulls/'+number+'/reviews', pushed) : undefined,
  ]);
  const ci=summarizeChecks(runs,statuses,pushed);
  const diagnostics = ci.state === 'failure' ? await failedAnnotations(api, path, runs, pushed) : {};
  const [latest,origin,tip,baseTip,latestPr] = await Promise.all([reviewStatus(root),reviewOrigin(root),branchInfo(branch),branchInfo(base),find()]);
  if (latestPr.length !== open.length || (current && (latestPr[0].number !== number ||
      obj(latestPr[0].head).sha !== pushed || obj(latestPr[0].base).ref !== base ||
      latestPr[0].draft !== current.draft))) error('updating_pr');
  if (latest.revision!==status.revision || origin!==repo || obj(tip.commit).sha!==pushed || obj(baseTip.commit).sha!==baseHead) {
    error('branch_changed');
  }
  const pr=current?{number:Number(number),title:str(current.title),url:'https://github.com/'+repo+'/pull/'+number,
    draft:current.draft===true}:null;
  const version=createHash('sha256').update(JSON.stringify([status.revision,repo,base,baseHead,pushed,number])).digest('hex');
  return {version,repo,head,branch,pushed,base,baseHead,pr,ci,reviews,...feedback,...diagnostics,dirty:latest.files.length>0,
    matchesHead:head===pushed, verified:head===pushed && !latest.files.length && ci.state==='success'};
}

export async function createDraft(root:string, request:{version:string;title:string;body:string}, api:GitHubApi=githubApi(), sessionId?:string) {
  if (typeof request.title!=='string' || !request.title.trim() || request.title.length>200
      || typeof request.body!=='string' || request.body.length>30000) error('invalid_draft');
  const release = beginWorkspaceOperation(root, '创建草稿 PR', sessionId);
  try {
    const view=await readDelivery(root,api);
    if (view.version!==request.version || view.pr || !view.matchesHead || view.dirty || view.head===view.baseHead) {
      error('review_draft');
    }
    // Survive a lost receipt or service restart. Never store PR text, credentials
    // or the repository path. All worktrees targeting this same PR share a key.
    const key = createHash('sha256').update(JSON.stringify([homedir(),view.repo.toLowerCase(),
      view.branch,view.head,view.base])).digest('hex');
    const marker = path.join(tmpdir(),'icecoder-pr-' + key + '.pending');
    await withStoreClaim(marker, async () => {
      const pending = await fs.lstat(marker).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err;
        return undefined;
      });
      if (pending) {
        if (!pending.isFile() || Date.now() - pending.mtimeMs < 120000) {
          error('duplicate_draft');
        }
        await fs.unlink(marker);
      }
      await fs.writeFile(marker, '', {flag:'wx',mode:0o600});
    });
    let result:Fields;
    try {
      result=obj(await api('/repos/'+view.repo+'/pulls',{title:request.title.trim(),body:request.body,head:view.branch,base:view.base,draft:true}));
      const src=obj(result.head), dst=obj(result.base);
      if (!Number.isSafeInteger(result.number) || Number(result.number)<1 ||
          src.sha!==view.head || src.ref!==view.branch || !same(obj(src.repo).full_name,view.repo) ||
          dst.ref!==view.base || (dst.sha!=null && dst.sha!==view.baseHead) ||
          (dst.repo!=null && !same(obj(dst.repo).full_name,view.repo)) || result.draft===false ||
          result.state==='closed') throw Error('Incomplete PR receipt');
    } catch {
      // A timeout can arrive after GitHub has accepted the write. Reconcile
      // with one read, never replay the POST or trust a same-title PR alone.
      const query=new URLSearchParams({head:view.repo.split('/')[0]+':'+view.branch,state:'open',per_page:'100'});
      const matches=await api('/repos/'+view.repo+'/pulls?'+query).then(items).catch(()=>[]);
      const pr=matches.length===1 ? matches[0] : undefined;
      if (pr && pr.draft===true && (pr.state==null || pr.state==='open')
          && Number.isSafeInteger(pr.number) && Number(pr.number)>0 &&
          pr.title===request.title.trim() && (pr.body??'')===request.body &&
          obj(pr.head).sha===view.head && obj(pr.head).ref===view.branch &&
          same(obj(obj(pr.head).repo).full_name,view.repo) && obj(pr.base).ref===view.base &&
          obj(pr.base).sha===view.baseHead && same(obj(obj(pr.base).repo).full_name,view.repo)) {
        return {number:Number(pr.number),head:view.head,reconciled:true};
      }
      throw new GitWorkspaceError('unverified_draft');
    }
    return {number:Number(result.number),head:view.head};
  } finally { release(); }
}
