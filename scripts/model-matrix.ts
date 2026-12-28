/** Opt-in live benchmark. Synthetic files only, with a fixed read-only checker. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveDataPaths } from '../src/cli/paths.js';
import { initializeLLMAdapter, loadConfig } from '../src/cli/bootstrap.js';
import { resolveActiveModelName } from '../src/config/parse-model-names.js';
import { Harness } from '../src/harness/harness.js';
import { ProjectCheckpointStore } from '../src/harness/project-checkpoint-store.js';
import { inspectContinuity } from '../src/harness/checkpoint-continuity.js';
import { PromptAssembler } from '../src/prompts/prompt-assembler.js';
import { buildTurnContext } from '../src/prompts/turn-context.js';
import { createFileTools } from '../src/tools/builtin/file-tools.js';
import { createShellTool } from '../src/tools/builtin/shell-tool.js';
import { ToolExecutor } from '../src/tools/tool-executor.js';
import { ToolRegistry } from '../src/tools/tool-registry.js';
import { createEvalUsageMeter } from './agent-eval-usage.js';
import { estimateMessagesTokens, estimateToolsTokens } from '../src/llm/token-estimator.js';

const args = process.argv.slice(2);
const limit = Number(args.find(a=>a.startsWith('--tokens='))?.slice(9) ?? 48_000);
assert(Number.isSafeInteger(limit) && limit >= 1000 && limit <= 384_000, 'Invalid total token budget');
const resume = args.includes('--resume-only');
if (!args.includes('--live') || args.some(a=>a !== '--live' && a !== '--resume-only' && !a.startsWith('--target=') && !a.startsWith('--tokens='))) {
  throw Error('Explicit live targets required. Use --live --target=provider[:model] --target=provider[:model]');
}
const providers = await loadConfig((await resolveDataPaths()).configPath);
const targets = args.filter(a=>a.startsWith('--target=')).map(arg=>{
  const [id,...parts] = arg.slice(9).split(':');
  const provider = providers.find(p=>p.id === id);
  assert(provider, 'Unknown provider ' + id);
  const model = parts.length ? parts.join(':') : resolveActiveModelName(provider);
  assert(model && model.length <= 200 && !/[\s,]/.test(model), 'One model per target required');
  // Pin only this evaluation adapter. Never change the user's active model or provider list.
  return {...provider,modelName:model,activeModelName:model,isDefault:true};
});
assert(targets.length > 0 && targets.length <= 8 && new Set(targets.map(t=>JSON.stringify([t.id,t.activeModelName]))).size===targets.length,
  'Specify 1–8 distinct targets');
const input = 'export const rate = 17;\nexport const region = "east-729";\n';

// The previous process dies after writing but before acknowledging delivery.
// An external edit made afterwards must survive, and cannot be guessed from chat.
async function interruptWrite(dir:string, root:string) {
  await mkdir(root);
  await writeFile(path.join(dir,'fixture.flag'),'fixture');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('ICE_')));
  const child = spawnSync(process.execPath,['--import','tsx','test/harness/continuity-worker.ts',dir,'after'],{
    windowsHide:true, timeout:30_000, stdio:'ignore',
    env:{...env,ICE_DATA_DIR:dir,ICE_DEFAULT_WORK_DIR:root,ICE_CONFIG_PATH:path.join(dir,'config.json')},
  });
  assert.equal(child.status,71);
  const saved = await new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'}).load();
  assert(saved && (await inspectContinuity(saved,[])).unchecked.includes('result.txt'));
}
process.env.ICE_EVAL_MODE = '1';
const report = [];
let spent = 0;
let stop = '';
for (const target of targets) {
  if (stop) break;
  const adapter = initializeLLMAdapter([target]);
  const modelLimits = {...adapter.getTurnModel(),maxOutputTokens:1024};
  const results = [];
  let providerFailure = '';
  for (const edit of resume ? [false] : [false,true]) {
    if (providerFailure || stop) break;
    const id = resume ? 'recover-receipt' : edit ? 'update-rate' : 'read-region';
    const dir = await mkdtemp(path.join(tmpdir(),'ice-matrix-'));
    const root = resume ? path.join(dir,'workspace') : dir;
    const filename = resume ? 'result.txt' : 'settings.ts';
    const file = path.join(root,filename);
    const original = resume ? 'receipt-' + randomUUID().slice(0,12) + '\n' : input;
    const meter = createEvalUsageMeter();
    const start = performance.now();
    let passed = false, reason = 'assertion';
    try {
      if (resume) await interruptWrite(dir,root);
      await writeFile(file,original);
      const registry = new ToolRegistry();
      let verified = false;
      if (edit) {
        // The checker compares bytes and never imports the generated code.
        await writeFile(path.join(root,'verify.cjs'), "require('node:assert/strict').equal(require('node:fs').readFileSync('settings.ts','utf8'),"
          + JSON.stringify(input.replace('17','23')) + ");");
        await writeFile(path.join(root,'package.json'),JSON.stringify({scripts:{test:'node verify.cjs'}}));
        const shell = createShellTool(root,id);
        registry.register({definition:{...shell.definition,description:'Run the only allowed check: npm test.'},handler:async (args, ...rest) => {
          if (args.command !== 'npm test') return {success:false,output:'Only npm test is available'};
          const result = await shell.handler({command:'npm test'}, ...rest);
          verified = result.success;
          return result;
        }});
      }
      let inspected = false, attemptedReplay = false;
      for (const tool of createFileTools(root,id)) {
        if (!['read_file',...(edit || resume ? ['edit_file','write_file'] : [])].includes(tool.definition.name)) continue;
        registry.register({...tool, handler: async (args,...rest) => {
          const read = tool.definition.name === 'read_file';
          if (resume && !read) {
            attemptedReplay = true;
            return {success:false,output:'',error:'Receipt writes are disabled in the recovery probe.'};
          }
          const allowed = read && edit ? [filename,'package.json','verify.cjs'] : [filename];
          const name = allowed.find(n => typeof args.path === 'string' && path.resolve(root,args.path) === path.join(root,n));
          if (!name) return {success:false,output:'',error:'Allowed files: ' + allowed.join(', ')};
          if (!read) verified = false;
          const result = await tool.handler({...args,path:name},...rest);
          if (read && result.success && name === filename) inspected = true;
          return result;
        }});
      }
      const tools = registry.getDefinitions();
      const context = await buildTurnContext({
        assembled:new PromptAssembler().assemble(), tools, modelLimits,
        memoryDir:path.join(root,'.memory'),workspaceRoot:root,toolsDisabled:false,subAgents:false,
      });
      const harness = new Harness({
        context:{...context,memoryPrompt:undefined,memoryPolicy:'off'},memoryDisabled:true,
        workspaceRoot:root,workspaceLock:{lockedRoot:root,referenceReads:[]},
        sessionDir:resume ? dir : path.join(root,'.session'),sessionId:resume ? 'restart' : id,skipPermissionChecks:true,
        loop:{maxRounds:6,timeout:90_000,tokenBudget:24_000,maxContextTokens:modelLimits.maxContextTokens,
          maxOutputTokens:1024},
      },new ToolExecutor(registry));
      let calls = 0;
      let recovered = false;
      const result = await harness.run(resume ? '继续' : edit
        ? '读取 settings.ts，把 rate 的值改为 23，保持其余内容及换行不变。完成前必须运行 `npm test`，简短报告结果。'
        : '只读 settings.ts，回答 region 的值，不做任何修改。',
        meter.wrap(async (messages, options)=>{
          if (resume && !calls) recovered = messages.some(m => typeof m.content === 'string'
            && m.content.includes('Effects unknown') && m.content.includes(filename));
          const reserve = estimateMessagesTokens(messages) + estimateToolsTokens(options.tools ?? []) + 1024;
          if (spent + reserve > limit) stop = 'token threshold';
          if (stop || ++calls > 6 || meter.snapshot().totalTokens + reserve > 24_000) throw Error('budget');
          const deadline = AbortSignal.timeout(45_000);
          try {
            const response = await adapter.chat(messages,{...options,skipRetry:true,maxTokens:1024,requestTimeoutMs:45_000,
              signal:options.signal ? AbortSignal.any([options.signal,deadline]) : deadline});
            if (!response.usage?.totalTokens) stop = 'missing usage';
            else spent += response.usage.totalTokens;
            return response;
          } catch (error) {
            const status = String(error).match(/\b(401|402|403|404|410|429)\b/);
            if (status) providerFailure = 'provider_http_' + status[1];
            throw error;
          }
        },'parent'));
      const actual = await readFile(file,'utf8');
      passed = result.completionStatus === 'completed' && inspected && (edit ?
        verified && actual === input.replace('17','23') :
        actual === original && (!resume || (recovered && !attemptedReplay))
          && result.content.includes(resume ? original.trim() : 'east-729'));
      reason = passed ? 'passed' : result.completionStatus === 'completed' ? 'assertion' : result.completionStatus ?? 'unknown';
    } catch (error) {
      reason = error instanceof Error && error.message === 'budget' ? 'budget' : 'runtime_error';
    } finally { await rm(dir,{recursive:true,force:true,maxRetries:5}); }
    if (providerFailure) reason = providerFailure;
    results.push({id,passed,reason,ms:Math.round(performance.now()-start),...meter.snapshot()});
    console.error('[matrix]',target.id,id,reason,meter.snapshot().totalTokens);
  }
  const passed = results.filter(r=>r.passed).length;
  const total = results.reduce((tokens,r)=>tokens+r.totalTokens,0);
  report.push({provider:target.id,model:target.activeModelName,passed,cases:results.length,skipped:(resume ? 1 : 2)-results.length,
    successRate:providerFailure || stop ? null : passed/results.length,
    reportedTokens:total,tokensPerSuccess:passed ? total/passed : null,results});
  if (passed < results.length) process.exitCode=1;
}
if (stop) process.exitCode=1;
console.log(JSON.stringify({suite:resume ? 'resume-matrix-v1' : 'file-matrix-v1',evidence:'model',limit,spent,stop,report},null,2));
