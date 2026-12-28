/** Opt-in live benchmark. Synthetic files only, with a fixed read-only checker. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveDataPaths } from '../src/cli/paths.js';
import { initializeLLMAdapter, loadConfig } from '../src/cli/bootstrap.js';
import { resolveActiveModelName } from '../src/config/parse-model-names.js';
import { Harness } from '../src/harness/harness.js';
import { PromptAssembler } from '../src/prompts/prompt-assembler.js';
import { buildTurnContext } from '../src/prompts/turn-context.js';
import { createFileTools } from '../src/tools/builtin/file-tools.js';
import { createShellTool } from '../src/tools/builtin/shell-tool.js';
import { ToolExecutor } from '../src/tools/tool-executor.js';
import { ToolRegistry } from '../src/tools/tool-registry.js';
import { createEvalUsageMeter } from './agent-eval-usage.js';

const args = process.argv.slice(2);
if (!args.includes('--live') || args.some(a=>a !== '--live' && !a.startsWith('--target='))) {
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
process.env.ICE_EVAL_MODE = '1';
const report = [];
for (const target of targets) {
  const adapter = initializeLLMAdapter([target]);
  const modelLimits = {...adapter.getTurnModel(),maxOutputTokens:1024};
  const results = [];
  let providerFailure = '';
  for (const edit of [false,true]) {
    if (providerFailure) break;
    const id = edit ? 'update-rate' : 'read-region';
    const root = await mkdtemp(path.join(tmpdir(),'ice-matrix-'));
    const file = path.join(root,'settings.ts');
    const meter = createEvalUsageMeter();
    const start = performance.now();
    let passed = false, reason = 'assertion';
    try {
      await writeFile(file,input);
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
      let inspected = false;
      for (const tool of createFileTools(root,id)) {
        if (!['read_file',...(edit ? ['edit_file','write_file'] : [])].includes(tool.definition.name)) continue;
        registry.register({...tool, handler: async (args,...rest) => {
          const read = tool.definition.name === 'read_file';
          const allowed = read && edit ? ['settings.ts','package.json','verify.cjs'] : ['settings.ts'];
          const name = allowed.find(n => typeof args.path === 'string' && path.resolve(root,args.path) === path.join(root,n));
          if (!name) return {success:false,output:'',error:'Allowed files: ' + allowed.join(', ')};
          if (!read) verified = false;
          const result = await tool.handler({...args,path:name},...rest);
          if (read && result.success && name === 'settings.ts') inspected = true;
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
        sessionDir:path.join(root,'.session'),sessionId:id,skipPermissionChecks:true,
        loop:{maxRounds:6,timeout:90_000,tokenBudget:24_000,maxContextTokens:modelLimits.maxContextTokens,
          maxOutputTokens:1024},
      },new ToolExecutor(registry));
      let calls = 0;
      const result = await harness.run(edit
        ? '读取 settings.ts，把 rate 的值改为 23，保持其余内容及换行不变。完成前必须运行 `npm test`，简短报告结果。'
        : '只读 settings.ts，回答 region 的值，不做任何修改。',
        meter.wrap(async (messages, options)=>{
          if (++calls > 6 || meter.snapshot().totalTokens >= 24_000) throw Error('budget');
          const deadline = AbortSignal.timeout(45_000);
          try {
            return await adapter.chat(messages,{...options,skipRetry:true,maxTokens:1024,requestTimeoutMs:45_000,
              signal:options.signal ? AbortSignal.any([options.signal,deadline]) : deadline});
          } catch (error) {
            const status = String(error).match(/\b(401|402|403|404|410|429)\b/);
            if (status) providerFailure = 'provider_http_' + status[1];
            throw error;
          }
        },'parent'));
      const actual = await readFile(file,'utf8');
      passed = result.completionStatus === 'completed' && inspected && (edit ?
        verified && actual === input.replace('17','23') : actual === input && result.content.includes('east-729'));
      reason = passed ? 'passed' : result.completionStatus === 'completed' ? 'assertion' : result.completionStatus ?? 'unknown';
    } catch (error) {
      reason = error instanceof Error && error.message === 'budget' ? 'budget' : 'runtime_error';
    } finally { await rm(root,{recursive:true,force:true,maxRetries:5}); }
    if (providerFailure) reason = providerFailure;
    results.push({id,passed,reason,ms:Math.round(performance.now()-start),...meter.snapshot()});
    console.error('[matrix]',target.id,id,reason,meter.snapshot().totalTokens);
  }
  const passed = results.filter(r=>r.passed).length;
  const total = results.reduce((tokens,r)=>tokens+r.totalTokens,0);
  report.push({provider:target.id,model:target.activeModelName,passed,cases:results.length,skipped:2-results.length,
    successRate:providerFailure ? null : passed/results.length,
    reportedTokens:total,tokensPerSuccess:passed ? total/passed : null,results});
  if (passed < results.length) process.exitCode=1;
}
console.log(JSON.stringify({suite:'file-matrix-v1',evidence:'model',report},null,2));
