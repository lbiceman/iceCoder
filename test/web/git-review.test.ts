import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { compareReview, reviewStatus, reviewDiff, changeReview, reviewWorktrees, reviewOverview } from '../../src/tools/builtin/git-review.js';
import { createReviewChangesTool } from '../../src/tools/builtin/review-changes.js';
import { resolveGitExecutable } from '../../src/tools/builtin/git-tool.js';
import { createDraft, readDelivery, summarizeChecks, type GitHubApi } from '../../src/tools/builtin/github-delivery.js';

describe('Git review in a disposable repository', () => {
  let dir: string, root: string;
  const git = (...args: string[]) => execFileSync(resolveGitExecutable(), args, { cwd: root, encoding: 'utf8', windowsHide: true });
  const file = '测试 examples.txt';
  const content = Array.from({ length: 24 }, (_, i) => 'line ' + i + '\n').join('');
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ice-review-'));
    root = path.join(dir, 'repo');
    execFileSync(resolveGitExecutable(), ['init', '--quiet', root], { windowsHide: true });
    git('config', 'user.email', 'test@example.invalid');
    git('config', 'user.name', 'Tester');
    git('config', 'commit.gpgSign', 'false');
    git('config', 'core.autocrlf', 'false');
    await writeFile(path.join(root, file), content);
    git('add', '--', file);
    git('commit', '-qm', 'initial');
  });
  afterEach(async () => { await rm(dir, { force: true, recursive: true, maxRetries: 5 }); });

  it('distinguishes plain folders, repository subdirectories, missing workspaces and missing Git', async () => {
    const subdir = path.join(root, 'src');
    await mkdir(subdir);
    await expect(reviewStatus(dir)).rejects.toMatchObject({ code: 'not_repository' });
    await expect(reviewWorktrees(subdir)).rejects.toMatchObject({ code: 'not_root' });
    await expect(reviewOverview(path.join(dir, 'missing'))).rejects.toMatchObject({ code: 'workspace_missing' });
    try {
      vi.stubEnv('ICE_GIT_EXECUTABLE', path.join(dir, 'missing-git'));
      await expect(reviewStatus(root)).rejects.toMatchObject({ code: 'git_missing' });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('counts a file only once when it has both staged and unstaged edits', async () => {
    const branch = git('branch','--show-current').trim();
    expect(await reviewOverview(root)).toEqual({branch,changed:0});
    await writeFile(path.join(root,file),'staged');
    git('add','--',file);
    await writeFile(path.join(root,file),'pending');
    expect(await reviewOverview(root)).toEqual({branch,changed:1});
    expect((await reviewStatus(root)).files).toEqual([
      {path:file, staged:true, status:'M'}, {path:file, staged:false, status:'M'},
    ]);
  });

  it('reads detached HEAD and preserves leading spaces in staged and untracked paths', async () => {
    git('checkout','--quiet','--detach','HEAD');
    const name = '  leading name.txt';
    await writeFile(path.join(root,name),'content');
    expect(await reviewStatus(root)).toMatchObject({
      branch:'HEAD',head:git('rev-parse','HEAD').trim(),files:[{path:name,staged:false,status:'?'}],
    });
    git('add','--',name);
    expect((await reviewStatus(root)).files).toEqual([{path:name,staged:true,status:'A'}]);
  });

  function fixture(){
    git('remote','add','origin','git@github.com:example/project.git');
    git('checkout','-qb','feature/one');
    const head=git('rev-parse','HEAD').trim();
    const state={head,base:'a'.repeat(40),open:false,posts:0,fail:false};
    const api:GitHubApi=async (endpoint,payload)=>{
      const route=endpoint.replace('/repos/example/project','');
      const pr={number:42,title:'test',head:{sha:state.head,ref:'feature/one',repo:{full_name:'example/project'}},base:{ref:'main'}};
      if(route==='') return {full_name:'example/project',default_branch:'main'};
      if(route==='/branches/main')return {name:'main',commit:{sha:state.base}};
      if(route==='/branches/feature%2Fone')return {name:'feature/one',commit:{sha:state.head}};
      if(route.startsWith('/pulls?'))return state.open?[pr]:[];
      if(route==='/pulls/42' && state.open) return {...pr,state:'open',mergeable:true,
        base:{...pr.base,sha:state.base,repo:{full_name:'example/project'}}};
      if(route.startsWith('/pulls/42/comments?'))return [{path:'test',line:2,body:'check this',commit_id:head}];
      if(route.includes('/check-runs?'))return {total_count:1,check_runs:[{head_sha:state.head,name:'test',status:'completed',conclusion:state.fail?'failure':'success'}]};
      if(route.includes('/status?'))return {total_count:0,sha:state.head,statuses:[]};
      if(route==='/pulls' && payload){
        state.posts++;
        expect(payload).toEqual({draft:true,title:'fix',body:'tests',head:'feature/one',base:'main'});
        state.open=true;
        return {...pr,title:payload.title,body:payload.body,draft:true,state:'open',
          base:{...pr.base,sha:state.base,repo:{full_name:'example/project'}}};
      }
      throw new Error('Unexpected request '+endpoint);
    };
    return {state,api};
  }
  it.each([[true,'mergeable'],[false,'conflict'],[null,'checking'],[undefined,'unknown']] as const)(
    'requires a confirmed merge result even when all checks pass (%s)', async (mergeable,expected)=>{
      const {api,state}=fixture();
      state.open=true;
      const view=await readDelivery(root,async endpoint=>{
        if (endpoint.includes('/reviews?')) return [];
        if (!endpoint.endsWith('/pulls/42')) return api(endpoint);
        if (mergeable===undefined) throw Error('offline');
        return {...await api(endpoint) as object,mergeable};
      });
      expect(view.pr?.mergeability).toBe(expected);
      expect(view.ci.state).toBe('success');
      expect(view.verified).toBe(mergeable===true);
    });
  it.each([['blocked','blocked'],['unstable','blocked'],['behind','behind'],['draft','draft'],['unexpected','unknown']])(
    'does not mark a PR as verified just because the merge is conflict-free (%s)', async (status,expected)=>{
      const {api,state}=fixture();
      state.open=true;
      const view=await readDelivery(root,async endpoint=>{
        if (endpoint.includes('/reviews?')) return [];
        if (!endpoint.endsWith('/pulls/42')) return api(endpoint);
        return {...await api(endpoint) as object,mergeable:true,mergeable_state:status};
      });
      expect(view).toMatchObject({ci:{state:'success'},pr:{mergeability:expected},verified:false});
    });
  it('rejects merge evidence from another revision', async()=>{
    const {api,state}=fixture();
    state.open=true;
    await expect(readDelivery(root, async endpoint=>{
      const result=await api(endpoint);
      if (!endpoint.endsWith('/pulls/42')) return result;
      const pr=result as {head:object};
      return {...pr,head:{...pr.head,sha:'b'.repeat(40)}};
    })).rejects.toMatchObject({code:'updating_pr'});
  });
  it('rejects a PR retargeted during CI collection, even with an unchanged head', async()=>{
    const {state,api}=fixture();
    state.open=true;
    let reads=0;
    await expect(readDelivery(root,async endpoint=>{
      if (endpoint.includes('/reviews?')) return [];
      const data=await api(endpoint);
      if (endpoint.includes('/pulls?') && ++reads===2) {
        const [pr]=data as {base:object}[];
        return [{...pr,base:{...pr.base,sha:'b'.repeat(40)}}];
      }
      return data;
    })).rejects.toMatchObject({code:'updating_pr'});
    expect(reads).toBe(2);
    expect(state.posts).toBe(0);
  },45000);
  it('does not post when the remote default target changes during preflight', async()=>{
    const {state,api}=fixture();
    const {version}=await readDelivery(root,api);
    let checks = 0;
    await expect(createDraft(root,{version,title:'fix',body:'tests'},async (endpoint,payload)=>{
      const data=await api(endpoint,payload);
      if (endpoint==='/repos/example/project' && ++checks > 1) {
        return {...data as object,default_branch:'next'};
      }
      return data;
    })).rejects.toMatchObject({code:'review_draft'});
    expect(state.posts).toBe(0);
  });
  it('creates only the confirmed draft, rechecks its head and retrieves CI and comments',async()=>{
    const {state,api}=fixture();
    const view=await readDelivery(root,api);
    expect(view.verified).toBe(true);
    const req={version:view.version,title:'fix',body:'tests'};
    const attempts=await Promise.allSettled([createDraft(root,req,api),createDraft(root,req,api)]);
    expect(attempts.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    await expect(createDraft(root,req,api)).rejects.toThrow();
    expect(state.posts).toBe(1);
    state.fail=true;
    expect(await readDelivery(root,api)).toMatchObject({pr:{number:42},ci:{state:'failure'},verified:false,comments:[{current:true}]});
  },45000);
  it.each(['unavailable','changes_requested','approved'])('checks review state before reporting verified delivery (%s)',async outcome=>{
    const {state,api}=fixture();
    state.open=true;
    const view=await readDelivery(root,async endpoint=>{
      if(!endpoint.includes('/reviews?')) return api(endpoint);
      if(outcome==='unavailable') throw Error('review service offline');
      return [{id:1,user:{login:'reviewer'},state:outcome,commit_id:state.head}];
    });
    expect(view.ci.state).toBe('success');
    expect(view.verified).toBe(outcome==='approved');
  },45000);
  it('does not accept a mismatched successful POST and never submits a second draft',async()=>{
    const {state,api}=fixture();
    const {version}=await readDelivery(root,api);
    await expect(createDraft(root,{version,title:'fix',body:'tests'},async (endpoint,payload)=>{
      const response=await api(endpoint,payload);
      return payload ? {...response as object,body:'unexpected'} : response;
    })).rejects.toMatchObject({code:'unverified_draft'});
    expect(state.posts).toBe(1);
  });
  it.each([true,false])('reconciles an ambiguous POST only for an exact draft match (%s)',async matches=>{
    const {state,api}=fixture();
    const {version}=await readDelivery(root,api);
    const transport:GitHubApi=async(endpoint,payload)=>{
      if(payload){ await api(endpoint,payload); throw Error('timeout after write'); }
      if(state.open&&endpoint.includes('/pulls?'))return [{number:42,draft:true,title:'fix',body:matches?'tests':'other',
        head:{sha:state.head,ref:'feature/one',repo:{full_name:'example/project'}},
        base:{sha:state.base,ref:'main',repo:{full_name:'example/project'}}}];
      return api(endpoint);
    };
    const result=createDraft(root,{version,title:'fix',body:'tests'},transport);
    if(matches) await expect(result).resolves.toMatchObject({number:42,reconciled:true});
    else await expect(result).rejects.toThrow(/未确认/);
    expect(state.posts).toBe(1);
  });
  it('does not report success if only the second page changes during verification',async()=>{
    const {state,api}=fixture();
    let reads=0;
    const delivery=await readDelivery(root,async endpoint=>{
      if(!endpoint.includes('/check-runs?'))return api(endpoint);
      const second=endpoint.includes('&page=2');
      const changed=second && ++reads===2;
      return {total_count:2,check_runs:[{id:second?2:1,head_sha:state.head,name:'ci',
        status:changed?'in_progress':'completed',conclusion:changed?null:'success'}]};
    });
    expect(reads).toBe(2);
    expect(delivery.verified).toBe(false);
    expect(delivery.ci?.complete).toBe(false);
  });
  it.each([true,false])('never marks duplicate or failing check pages green (%s)',async duplicate=>{
    const {state,api}=fixture();
    const delivery=await readDelivery(root,async endpoint=>{
      if(!endpoint.includes('/check-runs?'))return api(endpoint);
      const second=endpoint.includes('&page=2');
      return {total_count:2,check_runs:[{id:second&&!duplicate?2:1,head_sha:state.head,name:'ci',status:'completed',
        conclusion:second?'failure':'success'}]};
    });
    expect(delivery.verified).toBe(false);
    expect(delivery.ci).toMatchObject({state:duplicate?'unknown':'failure',complete:!duplicate});
  });
  it('rejects dirty, moved base, mismatched commit and unexpected origin without sending',async()=>{
    const {state,api}=fixture();
    const {version}=await readDelivery(root,api);
    const create=()=>createDraft(root,{version,title:'fix',body:'tests'},api);
    await writeFile(path.join(root,file),'changed');
    expect((await readDelivery(root,api)).verified).toBe(false);
    await expect(create()).rejects.toThrow();
    await writeFile(path.join(root,file),content);
    state.base='b'.repeat(40);
    await expect(create()).rejects.toThrow();
    state.head='c'.repeat(40);
    expect((await readDelivery(root,api)).verified).toBe(false);
    await expect(create()).rejects.toThrow();
    git('remote','set-url','origin','https://other.invalid/example/project.git');
    await expect(readDelivery(root,async()=>{throw new Error('unexpected network');})).rejects.toThrow('github.com');
    expect(state.posts).toBe(0);
  },45000);
  it('distinguishes green CI from an incomplete review when comments are unavailable',async()=>{
    const {state,api}=fixture();
    state.open=true;
    const view = await readDelivery(root, async endpoint=>{
      if(endpoint.includes('/comments?')) throw Error('offline');
      return api(endpoint);
    });
    expect(view).toMatchObject({commentsPartial:true,verified:false,ci:{state:'success'}});
  });
  it('keeps readable review data when one CI source is unavailable and detects moving comments',async()=>{
    const {state,api}=fixture();
    state.open=true;
    let generation=0;
    const view=await readDelivery(root,async endpoint=>{
      if(endpoint.includes('/check-runs?')) throw Error('permission denied');
      if(endpoint.includes('/comments?')) {
        if(endpoint.endsWith('page=2')) return [];
        generation++;
        return Array.from({length:100},(_,id)=>({id:id+generation,path:'index.ts',line:3,body:'note',commit_id:state.head}));
      }
      return api(endpoint);
    });
    expect(view.comments).toHaveLength(100);
    expect(view).toMatchObject({pr:{number:42},commentsPartial:true,verified:false,ci:{complete:false,state:'unknown'}});
  });
  it('never submits a new draft if existing PR identities cannot be established',async()=>{
    const {api,state}=fixture();
    const {version}=await readDelivery(root,api);
    const incomplete: GitHubApi = async (url,body)=>url.includes('/pulls?')?[{number:7,head:{ref:'feature/one'}}]:api(url,body);
    await expect(createDraft(root,{version,title:'fix',body:'tests'},incomplete)).rejects.toMatchObject({code:'updating_pr'});
    expect(state.posts).toBe(0);
  });
  it('does not turn absent, truncated, mismatched or skipped checks into a green result',()=>{
    const latest={sha:'x',total_count:0,statuses:[]};
    const check={status:'completed',conclusion:'success',head_sha:'x'};
    expect(summarizeChecks({total_count:2,check_runs:[{...check,id:1},{...check,id:1}]},latest,'x').complete).toBe(false);
    expect(summarizeChecks({total_count:1,check_runs:[check]}, {sha:'x',total_count:2,state:'success',
      statuses:[{context:'Test',state:'success'},{context:'test ',state:'success'}]},'x').complete).toBe(false);
    for(const id of ['missing',0,-1]) {
      expect(summarizeChecks({total_count:1,check_runs:[{...check,id}]},latest,'x').state).toBe('unknown');
    }
    expect(summarizeChecks({total_count:2,check_runs:[check,check]},latest,'x').complete).toBe(false);
    const moved = {sha:'x',total_count:1,statuses:[{context:'lint',state:'success',sha:'old'}]};
    expect(summarizeChecks({total_count:1,check_runs:[check]},moved,'x').complete).toBe(false);
    const summary = summarizeChecks({total_count:3,check_runs:[
      {...check,id:42},{...check,id:64,head_sha:'old'},{...check,id:'bad'},
    ]},latest,'x');
    expect(summary.details.map(d=>'runId' in d ? d.runId : undefined)).toEqual([42,undefined,undefined]);
    for(const runs of [{total_count:0,check_runs:[]},{total_count:2,check_runs:[check]},
      {total_count:1,check_runs:[{...check,head_sha:'y'}]},{total_count:1,check_runs:[{...check,conclusion:'skipped'}]}]){
      expect(summarizeChecks(runs,latest,'x').state).toBe('unknown');
    }
    expect(summarizeChecks({total_count:1,check_runs:[check]},{sha:'x',total_count:1,statuses:[{state:'error'}]},'x').state).toBe('failure');
  });

  it('stages, unstages and discards only the reviewed hunk', async () => {
    const edited = content.replace('line 0', 'first').replace('line 23', 'last');
    await writeFile(path.join(root, file), edited);
    const diff = await reviewDiff(root, file, false);
    expect(diff.hunks).toHaveLength(2);
    await changeReview(root, { action: 'stage', path: file, version: diff.version, hunk: 1 });
    expect(git('show', ':' + file)).toBe(content.replace('line 23', 'last'));
    const staged = await reviewDiff(root, file, true);
    await changeReview(root, { action: 'unstage', path: file, version: staged.version });
    expect(git('show', ':' + file)).toBe(content);
    const fresh = await reviewDiff(root, file, false);
    await changeReview(root, { action: 'discard', path: file, version: fresh.version, hunk: 0 });
    expect(await readFile(path.join(root, file), 'utf8')).toBe(content.replace('line 23', 'last'));
  });
  it('rejects stale diffs, invalid paths and untracked file deletion', async () => {
    const name = 'new file.txt';
    await writeFile(path.join(root, name), 'new\n');
    const diff = await reviewDiff(root, name, false);
    await expect(changeReview(root, { action: 'discard', path: name, version: diff.version })).rejects.toThrow();
    await expect(reviewDiff(root, '../other', false)).rejects.toThrow();
    await writeFile(path.join(root, name), 'later\n');
    await expect(changeReview(root, { action: 'stage', path: name, version: diff.version })).rejects.toThrow();
    const fresh = await reviewDiff(root, name, false);
    await changeReview(root, { action: 'stage', path: name, version: fresh.version });
    expect(git('show', ':' + name)).toBe('later\n');
    const status = await reviewStatus(root);
    await changeReview(root, { action: 'commit', version: status.revision, message: 'add new file' });
    expect(git('log', '-1', '--format=%s').trim()).toBe('add new file');
  });
  it('invalidates a commit preview if the staged content changes without a status change', async () => {
    await writeFile(path.join(root, file), 'v1');
    git('add', '--', file);
    const first = await reviewStatus(root);
    await writeFile(path.join(root, file), 'v2');
    git('add', '--', file);
    await expect(changeReview(root, { action: 'commit', version: first.revision, message: 'stale' })).rejects.toThrow();
    expect(git('show', ':' + file)).toBe('v2');
  });
  it('copies both layers to a new branch and reopens only a listed worktree', async () => {
    await writeFile(path.join(root, file), 'index\n');
    git('add', '--', file);
    await writeFile(path.join(root, file), 'unstaged\n');
    await writeFile(path.join(root, 'private.txt'), 'untracked\n');
    const state = await reviewWorktrees(root);
    expect(state.trees[0].current).toBe(true);
    expect(state.carryToken).not.toBe('');
    const created = await changeReview(root, { action: 'worktree', version: state.revision, carryToken: state.carryToken });
    expect(git('-C', created.directory!, 'show', ':' + file)).toBe('index\n');
    expect(await readFile(path.join(created.directory!, file), 'utf8')).toBe('unstaged\n');
    await expect(readFile(path.join(created.directory!, 'private.txt'))).rejects.toThrow();
    expect(git('show', ':' + file)).toBe('index\n');
    const next = await reviewWorktrees(root);
    const other = next.trees.find(t => !t.current)!;
    const req = { action: 'openWorktree' as const, version: next.revision, path: other.directory, baseHead: other.head, baseBranch: other.branch };
    expect((await changeReview(root, req)).directory).toBe(other.directory);
    await expect(changeReview(root, { ...req, path: dir })).rejects.toThrow();
  }, 20000);
  it('pins branch commits and rejects changes made after the copy preview', async () => {
    git('branch', 'release/v1');
    await writeFile(path.join(root, file), 'v2');
    git('commit', '-qam', 'v2');
    await writeFile(path.join(root, file), 'v3');
    const state = await reviewWorktrees(root);
    const release = state.branches.find(b => b.name === 'release/v1')!;
    const req = { action: 'worktree' as const, version: state.revision };
    await writeFile(path.join(root, file), 'v4');
    await expect(changeReview(root, { ...req, carryToken: state.carryToken })).rejects.toThrow();
    const selected = { ...req, baseHead: release.head, baseBranch: release.name };
    const created = await changeReview(root, selected);
    expect(await readFile(path.join(created.directory!, file), 'utf8')).toBe(content);
    git('branch', '-f', 'release/v1', 'HEAD');
    await expect(changeReview(root, selected)).rejects.toThrow();
  }, 20000);
  it('lets a read-only reviewer page diffs, rejects stale continuations and ignores unlisted paths', async () => {
    const tool = createReviewChangesTool(root);
    await writeFile(path.join(root, file), 'long line\n'.repeat(1600) + 'last line\n');
    const listing = await tool.handler({});
    expect(listing.success).toBe(true);
    expect(listing.output).toContain(file);
    const first = await tool.handler({ path: file });
    const meta = JSON.parse(first.output.split('\n')[0]);
    expect(meta.nextOffset).toBe(12000);
    const next = { path: file, version: meta.version, offset: meta.nextOffset };
    expect((await tool.handler(next)).output).toContain('last line');
    expect((await tool.handler({ path: '../hidden' })).success).toBe(false);
    await writeFile(path.join(root, file), 'changed again');
    expect((await tool.handler(next)).success).toBe(false);
    expect(git('show', ':' + file)).toBe(content);
  }, 25000);
  it('pins merge-base comparisons to committed changes only and rejects stale ranges', async () => {
    git('branch', 'base');
    await writeFile(path.join(root, file), 'commit change\n');
    git('commit', '-qam', 'deliver feature');
    await writeFile(path.join(root, file), 'private unstaged edit\n');
    const result = await compareReview(root, 'base');
    if (!('comparison' in result) || !result.comparison) throw new Error('expected comparison');
    expect(result.files).toHaveLength(1);
    expect(result.comparison.commits[0]).toContain('deliver feature');
    const diff = await compareReview(root, 'base', file, result.revision);
    expect(diff).toMatchObject({ writable: false, partial: false });
    expect(JSON.stringify(diff)).toContain('commit change');
    expect(JSON.stringify(diff)).not.toContain('private unstaged');
    const review = await createReviewChangesTool(root).handler({ baseBranch: 'base', path: file, revision: result.revision });
    expect(review.output).toContain('commit change');
    expect(review.output).not.toContain('private unstaged');
    await expect(compareReview(root, '--help')).rejects.toThrow();
    git('branch', '-f', 'base', 'HEAD');
    await expect(compareReview(root, 'base', file, result.revision)).rejects.toThrow();
  }, 20000);
  it('creates a separate checkout without copying uncommitted changes', async () => {
    await writeFile(path.join(root, file), 'local');
    const status = await reviewStatus(root);
    const result = await changeReview(root, { action: 'worktree', version: status.revision });
    expect(await readFile(path.join(result.directory!, file), 'utf8')).toBe(content);
    expect(await readFile(path.join(root, file), 'utf8')).toBe('local');
  });
});
