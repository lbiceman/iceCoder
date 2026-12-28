import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { LLMAdapterInterface, UnifiedMessage } from '../../src/llm/types.js';
import { createAgent, readAgent, updateAgent } from '../../src/agents/agent-store.js';
import { invalidateChangedReads, readVersion } from '../../src/harness/file-read-freshness.js';
import { selectMemoryTextWithCoverage } from '../../src/harness/memory-conversation.js';
import { Harness } from '../../src/harness/harness.js';
import { HarnessMemoryIntegration } from '../../src/harness/harness-memory.js';
import { ContextCompactor } from '../../src/harness/context-compactor.js';
import { fitRequestWindow } from '../../src/harness/request-window.js';
import { buildTurnContext } from '../../src/prompts/turn-context.js';
import { PromptAssembler } from '../../src/prompts/prompt-assembler.js';
import { createRememberProjectTool } from '../../src/tools/builtin/remember-project.js';
import { getOrCreateSessionLongTermMemoryWriteCap as cap, resetSessionLongTermMemoryWriteCaps } from '../../src/memory/file-memory/memory-write-pipeline.js';
import { bumpSessionContextWriteEpoch } from '../../src/harness/session-context-write-gate.js';
import { lastRequestBudget, recordRequestBudget } from '../../src/harness/request-budget-snapshot.js';
import { readNotesVersion, stampNotes } from '../../src/harness/notes-coverage.js';
import { buildCoNMemoryPrompt } from '../../src/harness/memory-prompt-budget.js';
import { taskConstraints } from '../../src/harness/task-constraints.js';
import { sessionMemoryRuntime } from '../../src/harness/session-memory-runtime.js';

let root: string, memoryDir: string, userDir: string, sessionDir: string;
const user = (content: string): UnifiedMessage => ({role:'user', content});
const assistant = (content: string): UnifiedMessage => ({role:'assistant', content});
const answer = (content: string) => ({
  content, finishReason: 'stop' as const,
  usage: {provider:'test', inputTokens:100, outputTokens:4, totalTokens:104},
});
const topic = '打包工具';
const fact = 'IceOrchid 项目构建规范要求使用 pnpm，代号 ORCHID782。';

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(),'ice-turn-memory-'));
  memoryDir = path.join(root, 'project');
  userDir = path.join(root, 'user');
  sessionDir = path.join(root, 'sessions');
  for (const dir of [memoryDir, userDir, sessionDir]) await mkdir(dir);
  for (const [key, value] of Object.entries({
    ICE_USER_MEMORY_DIR:userDir, ICE_MEMORY_DIR:memoryDir, ICE_SESSIONS_DIR:sessionDir,
    ICE_DATA_DIR:root, ICE_CONTEXT_WINDOW:'8192', ICE_AUTO_MEMORY_LIMIT:'1',
  })) vi.stubEnv(key, value);
});

afterEach(async () => {
  resetSessionLongTermMemoryWriteCaps();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, {recursive:true, force:true, maxRetries:5});
});

function memory(sessionId: string, onNotice?: (notice: string) => void) {
  const mem = new HarnessMemoryIntegration({memoryDir, workspaceRoot:root, sessionDir, sessionId, onNotice});
  vi.spyOn(mem as never, 'maybeDream').mockResolvedValue(undefined);
  vi.spyOn((mem as any).memoryDream,'recordSession').mockResolvedValue(undefined);
  return mem;
}

describe('long-running context and memory', () => {
  it('updates a matching preference at the cap without authorizing creation or assistant-only evidence', async () => {
    const sid = 'revise-preference';
    const extract = async (input:string, value:string, filename='editor-layout.md') => {
      const mem = memory(sid);
      const messages = [user(input),assistant('Assistant-only example: 999 tabs')];
      const chat = vi.fn(async (submitted:UnifiedMessage[]) => {
        expect(JSON.stringify(submitted)).not.toContain('999 tabs');
        return answer(JSON.stringify([{type:'user',memoryCategory:'stable_preference',filename,
          name:'编辑器缩进',description:'编辑器缩进设置',content:value,confidence:.95,evidenceStrength:'explicit'}]));
      });
      mem.onLoopStart(input,{chat} as unknown as LLMAdapterInterface);
      await mem.refreshRetainedMemories(messages);
      await mem.onLoopEnd(messages,1,200,undefined,{stopReason:'model_done'});
      await mem.drain(3000);
      mem.dispose();
      return chat.mock.calls.length;
    };
    const before = '编辑器缩进用两个空格';
    const after = '编辑器缩进用四个空格';
    expect(await extract('我喜欢'+before,before)).toBe(1);
    expect(await extract('我喜欢换个图标','图标','unrelated.md')).toBe(0);
    expect(await extract('我现在喜欢'+after,after,'new-file.md')).toBe(1);
    expect(await readdir(userDir)).not.toContain('new-file.md');
    expect(await extract('我现在喜欢'+after,after)).toBe(1);
    const saved = await readFile(path.join(userDir,'editor-layout.md'),'utf8');
    expect(saved).toContain(after);
    expect(saved).not.toContain(before);
    expect(sessionMemoryRuntime(sessionDir,sid,root,memoryDir).successful).toBe(1);
  });
  it('preserves corrections across notes, repeated compression, emergency fork and pre-send trimming', async () => {
    const cp = new ContextCompactor({keepRecent:8, enableLLMSummary:false});
    const correction = '修正，打包必须使用 pnpm，禁止改动锁文件。';
    const history = [user('维护安装脚本'), assistant('计划使用 npm')];
    const prior = stampNotes('# Current Task\n使用 npm', root, history);
    history.push(user(correction), assistant('已收到'), user('搜索打包器'), assistant('Found bundle delta 417'));
    const more = Array.from({length:36}, (_, i) => [user('核实目录 '+i), assistant('content '.repeat(180))]).flat();
    history.push(...more, user('继续工作'));
    const first = cp.compactWithSessionMemory(history, prior, {forceFullCompact:true});
    expect(JSON.stringify(first)).toContain('bundle delta 417');
    const second = await cp.compact([...first,...more], undefined, prior, {forceFullCompact:true});
    const fork = cp.compactForCheckpointResume(second, user('<resume-checkpoint>'), {maxRecentMessages:3, aggressive:true});
    const request = fitRequestWindow({messages: [...fork,...more,user('继续检查')], tools:[], blocks:[],
      window:8192, output:2048, calibration:1});
    for (const stage of [first,second,fork,request.normalized]) expect(JSON.stringify(stage)).toContain(correction);
    expect(request.budget.overflowTokens).toBe(0);
    expect(readNotesVersion(prior, root, history)?.covered).toBe(2);
    expect(readNotesVersion(prior, root, [user('changed'),history[1]])?.covered).toBe(0);
    expect(readNotesVersion(prior, root+'-other',history)).toBeNull();
    expect(taskConstraints([...history, user('新任务：生成一个图标')],8192).size).toBe(0);
  });

  it('does not mark unseen user text or truncated decisions as covered by session notes', () => {
    const history = [user('维护打包流程'),assistant('使用 pnpm'),user('同步文档')];
    expect(selectMemoryTextWithCoverage(history, 18000)).toEqual({messages:history, complete:true});
    expect(selectMemoryTextWithCoverage(history, 6).complete).toBe(false);
    expect(selectMemoryTextWithCoverage([user('a'.repeat(2001))], 18000).complete).toBe(false);
    expect(selectMemoryTextWithCoverage([assistant('b'.repeat(2001))], 18000).complete).toBe(false);
  });

  it('keeps the local transcript but prevents replay after an external edit or deletion', async () => {
    const file = path.join(root, 'config.ts');
    await writeFile(file, 'old setting');
    const history: UnifiedMessage[] = [
      {...assistant(''), toolCalls:[{id:'read1',name:'read_file',arguments:{path:'config.ts'}}]},
      {role:'tool', toolCallId:'read1', content:'old setting', toolResultMeta:{
        toolName:'read_file', strategy:'full', path:'config.ts', readVersion:await readVersion(file),
        lines:{start:1,end:1,total:1}, originalChars:11,originalTokens:3,injectedChars:11,injectedTokens:3,
      }},
    ];
    const cp = new ContextCompactor({maxReinjectFiles:2, maxReinjectTokens:1024});
    await invalidateChangedReads(history,root);
    expect(JSON.stringify(cp.extractRecentFileContents(history))).toContain('old setting');
    const deleted = history.slice();
    await writeFile(file, 'new setting from shell');
    await invalidateChangedReads(history,root);
    await rm(file);
    await invalidateChangedReads(deleted,root);
    for (const items of [history, deleted]) {
      expect(items[1].content).toBe('old setting');
      expect(items[1].apiSealedContent).toContain('read_file again');
      expect(items[1].toolResultMeta?.strategy).toBe('omitted');
      expect(cp.extractRecentFileContents(items)).toEqual([]);
    }
  });

  it.each(['不要记住我的偏好，以后请用 yarn。', 'Please don’t save this. I prefer npm.',
    '这次只在当前会话使用。不要写入长期记忆。'])('honors refusal despite old authorization (%s)', async message => {
    const mem = memory('decline');
    const chat = vi.fn();
    const messages = [user('请记住我们的构建工具'), assistant('好'), user(message),assistant('好的')];
    mem.onLoopStart('请记住我们的构建工具', {chat} as unknown as LLMAdapterInterface, {triggerUserMessage:message,messages});
    expect((await createRememberProjectTool(root,'decline').handler({topic,fact})).success).toBe(false);
    await mem.onLoopEnd(messages, 6, 200, undefined, {stopReason:'model_done'});
    await mem.drain(1000);
    expect(chat).not.toHaveBeenCalled();
    mem.dispose();
  });

  it('saves a per-agent policy, keeps it on legacy edits and enforces tool availability', async () => {
    const draft = {id:'writer', name:'Writer', prompt:'Edit docs', tools:['read_file','remember_project']};
    const dir = path.join(root, 'agents');
    await createAgent({...draft, memory:'off'},dir);
    await updateAgent('writer', draft, dir);
    expect((await readAgent('writer',dir))?.memory).toBe('off');
    await expect(updateAgent('writer',{...draft,memory:'invalid'},dir)).rejects.toMatchObject({status:400});
    const input = {assembled:new PromptAssembler().assemble({}), workspaceRoot:root, memoryDir, toolsDisabled:false,
      subAgents:false, tools:draft.tools.map(name=>({name,description:name,parameters:{type:'object' as const,properties:{}}}))};
    for (const mode of ['off','read','auto'] as const) {
      const agent = await updateAgent('writer',{...draft,memory:mode},dir);
      const context = await buildTurnContext({...input, agent});
      expect(context.memoryPolicy).toBe(mode);
      expect(Boolean(context.memoryPrompt)).toBe(mode!=='off');
      expect(context.tools?.some(t=>t.name==='remember_project')).toBe(mode==='auto');
    }
    const agent = await updateAgent('writer',{...draft,memory:'auto'},dir);
    expect((await buildTurnContext({...input,agent,toolsDisabled:true})).memoryPolicy).toBe('read');
    expect((await buildTurnContext({...input,agent,shellCollabActive:true})).memoryPolicy).toBe('off');
    expect((await buildTurnContext({...input,agent:{...agent,tools:[],memory:undefined}})).memoryPolicy).toBe('read');
    expect((await buildTurnContext(input)).memoryPolicy).toBe('auto');
  });

  it('accepts only the current author’s words and cancels writes on a later refusal or rollback', async () => {
    const mem = memory('author');
    const tool = createRememberProjectTool(root, 'author');
    const expanded = [user('[Active Skill: example]\n记住这个项目。\n[User Request]\n查看构建流程')];
    mem.onLoopStart('记住这个项目', null, {triggerUserMessage:'查看构建流程', messages:expanded});
    expect((await tool.handler({topic,fact})).success).toBe(false);
    mem.addUserSupplement('记住，以后不要使用 npm');
    expect((await tool.handler({topic,fact})).success).toBe(true);
    mem.addUserSupplement('不要再记住这个');
    expect((await tool.handler({topic,fact})).success).toBe(false);
    mem.onLoopStart('记住这个项目', null);
    const oldEpoch = bumpSessionContextWriteEpoch('author') - 1;
    expect((await tool.handler({topic,fact})).success).toBe(false);
    recordRequestBudget('author',{window:8000,input:300,output:1000,removed:0,toolCost:0},'',false,oldEpoch);
    expect(lastRequestBudget('author')).toBeUndefined();
    mem.dispose();
  });

  it('keeps a bounded per-turn explicit budget and permits updating existing topics', async () => {
    const mem = memory('writer');
    mem.onLoopStart('请记住以下项目规范', null);
    const tool = createRememberProjectTool(root,'writer');
    for(let i=0;i<4;i++) expect((await tool.handler({topic:topic+i,fact})).success).toBe(true);
    expect((await tool.handler({topic:topic+4,fact})).success).toBe(false);
    expect((await tool.handler({topic:topic+1,fact:'统一用 pnpm'})).success).toBe(true);
    mem.dispose();
    expect((await tool.handler({topic,fact})).success).toBe(false);
  });

  it.each([false,true])('deduplicates and isolates memory at the actual adapter, shell=%s', async shell => {
    const source = memory('seed');
    source.onLoopStart('请记住：'+fact,null);
    expect((await createRememberProjectTool(root,'seed').handler({topic,fact})).success).toBe(true);
    source.dispose();
    const context = await buildTurnContext({
      assembled: new PromptAssembler().assemble({}), workspaceRoot:root, memoryDir, toolsDisabled:false,
      subAgents:false, shellCollabActive:shell, tools:[{name:shell?'shell_exec':'read_file', description:'mock', parameters:{type:'object',properties:{}}}],
    });
    const id = 'audit-' + shell;
    const app = new Harness({context,loop:{maxRounds:3,timeout:4000},sessionId:id,workspaceRoot:root,memoryDir,
      shellCollabActive:shell, memoryReadOnly:true, skipCompletionGate:true},{} as never);
    const events: string[] = [];
    let wire = '';
    const result = await app.run('IceOrchid 项目的构建规范要求使用哪种工具？', async msgs => {
      wire = JSON.stringify(msgs);
      expect(events).toHaveLength(0);
      return answer('ok');
    }, e=>{if(e.memoryKind?.includes('hit')) events.push(e.memoryKind);},
    [user('旧会话'),user('<system-reminder>\n## Recalled Memories oldFact\n</system-reminder>'),assistant('ok')]);
    expect(wire).not.toContain('oldFact');
    expect(wire.match(/ORCHID782/g) ?? []).toHaveLength(shell ? 0 : 1);
    expect(JSON.stringify(result.messages)).not.toContain('ORCHID782');
    expect(events).toHaveLength(shell ? 0 : 1);
    expect(lastRequestBudget(id)?.memories).toHaveLength(shell ? 0 : 1);
    expect(JSON.stringify(lastRequestBudget(id))).not.toContain('ORCHID782');
    bumpSessionContextWriteEpoch(id);
    expect(lastRequestBudget(id)).toBeUndefined();
  });

  it('fits memory last and reports when no evidence fits', () => {
    const recall = buildCoNMemoryPrompt([{filename:'fact.md',type:'project',fact,description:'',age:'',
      recallCount:0,confidence:1,freshness:'fresh'}], 'test');
    const input = {messages:[user('继续')], tools:[], blocks:[],window:2048,output:512,calibration:1,recall};
    expect(fitRequestWindow(input).sentMemory).toContain('ORCHID782');
    const tight = fitRequestWindow({...input,sessionContext:'x'.repeat(6000)});
    expect(tight.sentMemory).toBe('');
    expect(JSON.stringify(tight.normalized)).not.toContain('ORCHID782');
  });

  it.each([true,false])('late extraction is scoped to its source and epoch, rollback=%s', async rollback => {
    const notices: string[] = [];
    const integration = memory('a', notice => notices.push(notice));
    const messages = [user('old evidence ABC123'),assistant('old response'), user('记住，我希望回答简洁。'),assistant('明白')];
    let release!: () => void;
    const ready = new Promise<void>(resolve=>{release=resolve;});
    let started!: () => void;
    const called = new Promise<void>(resolve=>{started=resolve;});
    let prompt='';
    const chat: LLMAdapterInterface['chat'] = async msgs => {
      started();
      prompt=JSON.stringify(msgs);
      await ready;
      return answer(JSON.stringify([{memoryCategory:'stable_preference',type:'user',filename:'user_style.md',
        name:'Answer style',description:'Short answers',content:'Prefers concise responses.',confidence:1}]));
    };
    integration.onLoopStart('记住，我希望回答简洁。',{chat} as LLMAdapterInterface,{messages});
    await integration.onLoopEnd(messages,1,500,undefined,{stopReason:'model_done'});
    await called;
    expect(prompt).not.toContain('ABC123');
    expect(notices).toEqual([]);
    if (rollback) bumpSessionContextWriteEpoch('a');
    const other=memory('b');
    release();
    await integration.drain(3000);
    expect(cap('b').writtenBasenames.size).toBe(0);
    expect(notices).toHaveLength(rollback?0:1);
    const files=await readdir(userDir);
    expect(files.includes('user_style.md')).toBe(!rollback);
    if(!rollback) expect(await readFile(path.join(userDir,'user_style.md'),'utf8')).toContain('concise');
    const runtime = sessionMemoryRuntime(sessionDir,'a',root,memoryDir);
    expect(runtime.successful).toBe(rollback ? 0 : 1);
    other.dispose();
    integration.dispose();
  });
});
