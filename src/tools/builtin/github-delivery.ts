import { GitWorkspaceError, type GitMessageCode } from './git-review-errors.js';
import { githubJson, githubResponseLimit } from './github-transport.js';
import { withStoreClaim } from '../../core/process-claims.js';
import { beginWorkspaceOperation } from '../../core/workspace-coordinator.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { deliveryStatus, reviewOrigin } from './git-review.js';
import type { Delivery } from '../../types/github-delivery.js';

export type GitHubApi = (endpoint:string, payload?:Record<string,unknown>)=>Promise<unknown>;
type Fields = Record<string,unknown>;
const obj = (v:unknown):Fields => v && typeof v === 'object' && !Array.isArray(v) ? v as Fields : {};
const str = (v:unknown) => typeof v === 'string' ? v : '';
const error = (code: GitMessageCode): never => { throw new GitWorkspaceError(code); };
const items = (v:unknown) => Array.isArray(v) ? v.map(obj) : error('github_response');
const same = (a:unknown,b:string) => str(a).toLowerCase() === b.toLowerCase();

export function githubApi(signal?:AbortSignal):GitHubApi {
  const token = process.env.ICE_GITHUB_TOKEN?.trim();
  return async (endpoint, body) => {
    signal?.throwIfAborted();
    if (!endpoint.startsWith('/repos/') || endpoint.includes('..')) error('github_path');
    if (!token) {
      return new Promise((resolve,reject)=>{
        const cmd = execFile('gh',['api','--hostname','github.com',endpoint,...(body?['--method','POST','--input','-']:[])],
          {cwd:homedir(),env:{...process.env,GH_PROMPT_DISABLED:'1'},timeout:16000,windowsHide:true,signal,maxBuffer:githubResponseLimit},
          (err,stdout)=>{
            if (err) return reject(new GitWorkspaceError(err.code === 'ENOENT' ? 'gh_missing' : 'gh_failed'));
            try { resolve(JSON.parse(stdout)); } catch { reject(new GitWorkspaceError('github_response')); }
          });
        cmd.stdin?.on('error',()=>{});
        cmd.stdin?.end(body?JSON.stringify(body):undefined);
      });
    }
    return githubJson(endpoint, token, body, signal);
  };
}

/** Pin every page to the same commit. A moving or duplicated page must never
 * turn a partially observed build green. Bound latency and data volume. */
export async function checkPages(api: GitHubApi, url: string, key: 'check_runs' | 'statuses', head: string) {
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
    if (part.total_count !== total ||
        (key === 'statuses' && (part.sha !== head || part.state !== first.state))) return partial();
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
    if (again.total_count !== total || (key === 'statuses' && (again.sha !== head || again.state !== first.state)) ||
        page.snapshot !== snapshot(items(again[key]))) return partial();
  }
  return {...first, [key]:rows};
}

export function summarizeChecks(runs:unknown, statuses:unknown, head:string) {
  const checks=obj(runs), legacy=obj(statuses);
  const list=items(checks.check_runs);
  const contexts=items(legacy.statuses);
  const runIds = list.flatMap(r => r.id == null ? [] : [String(r.id)]);
  const complete=checks.total_count===list.length && legacy.total_count===contexts.length
    && new Set(runIds).size===runIds.length
    && list.every(r=>r.id == null ? list.length === 1 && !!str(r.name).trim() : Number.isSafeInteger(r.id) && Number(r.id)>0)
    && new Set(contexts.map(r=>str(r.context).trim().toLowerCase())).size===contexts.length
    && legacy.sha===head && list.every(r=>r.head_sha===head)
    && contexts.every(r=>str(r.context).trim() && (r.sha == null || r.sha === head));
  const details=[
    ...list.map(r=>({name:str(r.name),source:'check:'+str(obj(r.app).slug),state:r.status==='completed' ? str(r.conclusion)||'unknown':'pending',
      ...(Number.isSafeInteger(r.id) && Number(r.id)>0 && r.head_sha===head ? {runId:Number(r.id)} : {}),
      summary:str(obj(r.output).title).slice(0,220)})),
    ...contexts.map(r=>({name:str(r.context),source:'status',state:str(r.state),summary:str(r.description).slice(0,220)})),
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
export async function reviewPages(api: GitHubApi, url: string, head: string) {
  const seen = new Set<string>();
  const comments: Delivery['comments'] = [];
  let commentsPartial = false;
  const load = async (page:number) => items(await api(url + '?sort=created&direction=desc&per_page=100&page=' + page));
  const snapshots: string[] = [];
  const signature = (rows:Fields[]) => JSON.stringify(rows.map(r=>[r.id,r.updated_at,r.commit_id,r.path,r.line,r.body]));
  for (let page = 1; page <= 5; page++) {
    let batch: Fields[];
    try {
      batch = await load(page);
      snapshots.push(signature(batch));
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
  // New comments can shift page boundaries even without a duplicate ID.
  if (snapshots.length > 1 && !commentsPartial) {
    const latest = await Promise.all(snapshots.map((_, i) => load(i+1).then(signature).catch(()=>undefined)));
    commentsPartial = snapshots.some((snapshot,i) => snapshot !== latest[i]);
  }
  return { comments, commentsPartial };
}

/** GitHub returns reviews in chronological order. A comment alone does not cancel a requested change. */
export async function readReviewDecisions(api: GitHubApi, url: string, head: string): Promise<NonNullable<Delivery['reviews']>> {
  const byAuthor = new Map<string, NonNullable<Delivery['reviews']>['decisions'][number]>();
  const seen = new Set<number>();
  const snapshots: string[] = [];
  const load = async (page:number) => items(await api(url + '?per_page=100&page=' + page));
  const signature = (rows:Fields[]) => JSON.stringify(rows.map(r =>
    [r.id, obj(r.user).login, r.state, r.commit_id, r.submitted_at]));
  let partial = false;
  for (let page = 1; page <= 5; page++) {
    let batch: Fields[];
    try { batch = await load(page); }
    catch { partial = true; break; }
    snapshots.push(signature(batch));
    for (const review of batch) {
      const id = Number(review.id);
      const author = str(obj(review.user).login);
      if (!author || !Number.isSafeInteger(id) || id <= 0 || seen.has(id)) { partial = true; continue; }
      seen.add(id);
      const key = author.toLowerCase();
      const state = str(review.state).toLowerCase();
      if (!['approved','dismissed','changes_requested','commented','pending'].includes(state)) {
        partial = true;
        continue;
      }
      // A push alone is not evidence that a reviewer withdrew a change request.
      // Older approvals, on the other hand, do not approve the new revision.
      if (review.commit_id !== head && state !== 'changes_requested' && state !== 'dismissed') continue;
      if (state === 'dismissed') byAuthor.delete(key);
      if (state === 'approved' || state === 'changes_requested') {
        byAuthor.set(key,{author,state,text:str(review.body).slice(0,600)});
      }
    }
    if (batch.length < 100) break;
    if (page === 5) partial = true;
  }
  // A review can be dismissed or replaced while later pages are loading.
  // Avoid another request on the common single-page path.
  if (!partial && snapshots.length > 1) {
    for (const [i, before] of snapshots.entries()) {
      const after = await load(i + 1).then(signature).catch(() => undefined);
      if (after !== before) { partial = true; break; }
    }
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
  const status=await deliveryStatus(root);
  const {branch,head}=status;
  if (!head || branch==='HEAD') error('detached');
  const repo=await reviewOrigin(root);
  const path='/repos/'+repo;
  const branchInfo=async (name:string)=>obj(await api(path+'/branches/'+encodeURIComponent(name)));
  const find=async()=>{
    const query=new URLSearchParams({head:repo.split('/')[0]+':'+branch,state:'open',per_page:'100'});
    const rows = items(await api(path+'/pulls?'+query));
    // A full page or a missing head identity cannot establish absence.
    // Do not enable another POST on ambiguous list responses.
    if (rows.length >= 100) error('updating_pr');
    return rows.filter(pr=>{
      const src=obj(pr.head);
      if (!str(src.ref) || !str(obj(src.repo).full_name)) error('updating_pr');
      return src.ref===branch && same(obj(src.repo).full_name,repo);
    });
  };
  const [info,remote,open]=await Promise.all([api(path),branchInfo(branch),find()]);
  if (!same(obj(info).full_name,repo) || remote.name!==branch) error('remote_changed');
  if (open.length>1) error('multiple_prs');
  const current=open[0];
  const base=current?str(obj(current.base).ref):str(obj(info).default_branch);
  if(!base || base===branch) error('feature_branch');
  const baseInfo=await branchInfo(base);
  if (baseInfo.name !== base) error('remote_changed');
  const baseHead=str(obj(baseInfo.commit).sha);
  const pushed=str(obj(remote.commit).sha);
  if (![baseHead,pushed].every(value=>/^[a-f0-9]{40,64}$/.test(value))) error('unknown_remote_commit');
  const number=current?.number;
  // Optional PR fields can be absent from lightweight transports. When
  // supplied they must agree with the branch snapshot used for the checks.
  const stalePr = (pr:Fields) => {
    const target = obj(pr.base);
    return (pr.state != null && pr.state !== 'open') || obj(pr.head).sha !== pushed ||
      target.ref !== base || (target.sha != null && target.sha !== baseHead) ||
      (target.repo != null && !same(obj(target.repo).full_name,repo));
  };
  if(current && (!Number.isSafeInteger(number) || Number(number)<1 || stalePr(current))) {
    error('updating_pr');
  }
  // The list API omits mergeability. Read the individual PR in parallel with
  // checks. A missing or pending answer must not hide the rest of the review.
  const [runs,statuses,feedback,reviews,detail] = await Promise.all([
    // A missing Checks permission should not hide the PR or remaining
    // status contexts. A negative total can never certify this snapshot.
    checkPages(api,path+'/commits/'+pushed+'/check-runs?per_page=100','check_runs',pushed)
      .catch(()=>({total_count:-1, check_runs:[]})),
    checkPages(api,path+'/commits/'+pushed+'/status?per_page=100','statuses',pushed)
      .catch(()=>({total_count:-1, statuses:[]})),
    current ? reviewPages(api, path+'/pulls/'+number+'/comments', pushed) : { comments: [], commentsPartial:false },
    current ? readReviewDecisions(api, path+'/pulls/'+number+'/reviews', pushed) : undefined,
    current ? api(path+'/pulls/'+number).then(obj).catch(() => undefined) : undefined,
  ]);
  if (detail && (detail.number!==number || stalePr(detail) ||
      obj(detail.head).ref!==branch || !same(obj(obj(detail.head).repo).full_name,repo))) error('updating_pr');
  const mergeability: NonNullable<Delivery['pr']>['mergeability'] =
    !detail || detail.state !== 'open' || obj(detail.base).sha !== baseHead ||
    !same(obj(obj(detail.base).repo).full_name,repo) ? 'unknown'
    : detail.mergeable === false ? 'conflict'
    : detail.draft === true || current?.draft === true || detail.mergeable_state === 'draft' ? 'draft'
    : detail.mergeable_state === 'behind' ? 'behind'
    : ['blocked','unstable','dirty'].includes(str(detail.mergeable_state)) ? 'blocked'
    : detail.mergeable_state != null && detail.mergeable_state !== 'clean' ? 'unknown'
    : detail.mergeable === true ? 'mergeable'
    : detail.mergeable === null ? 'checking' : 'unknown';
  const ci=summarizeChecks(runs,statuses,pushed);
  const diagnostics = ci.state === 'failure' ? await failedAnnotations(api, path, runs, pushed) : {};
  const [latest,origin,tip,baseTip,latestPr] = await Promise.all([deliveryStatus(root),reviewOrigin(root),branchInfo(branch),branchInfo(base),find()]);
  if (latestPr.length !== open.length || (current && (latestPr[0].number !== number ||
      stalePr(latestPr[0]) || latestPr[0].title !== current.title || latestPr[0].draft !== current.draft))) error('updating_pr');
  if (latest.revision!==status.revision || origin!==repo || tip.name!==branch || baseTip.name!==base ||
      obj(tip.commit).sha!==pushed || obj(baseTip.commit).sha!==baseHead) {
    error('branch_changed');
  }
  const pr=current?{number:Number(number),title:str(current.title),url:'https://github.com/'+repo+'/pull/'+number,
    draft:current.draft===true,mergeability}:null;
  const version=createHash('sha256').update(JSON.stringify([status.revision,repo,base,baseHead,pushed,number])).digest('hex');
  return {version,repo,head,branch,pushed,base,baseHead,pr,ci,reviews,...feedback,...diagnostics,dirty:latest.changed>0,
    matchesHead:head===pushed, verified:head===pushed && !latest.changed && ci.complete && ci.state==='success'
      && (!pr || pr.mergeability === 'mergeable')
      && !feedback.commentsPartial && !reviews?.partial && !reviews?.decisions.some(review=>review.state==='changes_requested')};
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
    // The default target can change while checks run, with both branch
    // names and tips still valid. Recheck only on submission, not every poll.
    const current = obj(await api('/repos/' + view.repo));
    if (!same(current.full_name,view.repo) || current.default_branch !== view.base) error('review_draft');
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
    // A transport can return a 2xx response with partial, stale or unrelated
    // fields. Apply the same identity check to the POST and recovery read.
    const matchesDraft = (pr:Fields) => pr.draft===true && (pr.state==null || pr.state==='open')
      && Number.isSafeInteger(pr.number) && Number(pr.number)>0
      && pr.title===request.title.trim() && (pr.body??'')===request.body
      && obj(pr.head).sha===view.head && obj(pr.head).ref===view.branch
      && same(obj(obj(pr.head).repo).full_name,view.repo) && obj(pr.base).ref===view.base
      && obj(pr.base).sha===view.baseHead && same(obj(obj(pr.base).repo).full_name,view.repo);
    let result:Fields;
    try {
      result=obj(await api('/repos/'+view.repo+'/pulls',{title:request.title.trim(),body:request.body,head:view.branch,base:view.base,draft:true}));
      if (!matchesDraft(result)) throw Error('Incomplete PR receipt');
    } catch {
      const query=new URLSearchParams({head:view.repo.split('/')[0]+':'+view.branch,state:'open',per_page:'100'});
      const matches=await api('/repos/'+view.repo+'/pulls?'+query).then(items).catch(()=>[]);
      if (matches.length===1 && matchesDraft(matches[0])) {
        return {number:Number(matches[0].number),head:view.head,reconciled:true};
      }
      throw new GitWorkspaceError('unverified_draft');
    }
    return {number:Number(result.number),head:view.head};
  } finally { release(); }
}
