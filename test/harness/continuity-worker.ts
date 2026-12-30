// Child process for fault injection. Only run on the fixture created by continuity.test.ts.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Harness } from '../../src/harness/harness.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ProjectCheckpointStore } from '../../src/harness/project-checkpoint-store.js';
import type { UnifiedMessage } from '../../src/llm/types.js';

const [dir, phase] = process.argv.slice(2);
const root = path.join(dir, 'workspace');
const target = phase === 'source' ? 'module.ts' : 'result.txt';
await fs.access(path.join(dir, 'fixture.flag'));
const registry = new ToolRegistry();
if (phase === 'during-read') {
  const compact = process.argv[4] === 'compact';
  const history: UnifiedMessage[] = [];
  const historyFile = path.join(dir,'client-history.json');
  if (compact) {
    const saved = await new ProjectCheckpointStore({sessionDir:dir,sessionId:'restart'}).load();
    if (!saved) throw Error('Missing checkpoint');
    // Simulate the conversation supplied by the client. Inject the constraint
    // only on the first attempt, not after every crash.
    const prior = await fs.readFile(historyFile,'utf8').catch(e => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (prior) history.push(...JSON.parse(prior));
    else {
      history.push(...saved.conversation.messages);
      history.push({role:'user',content:'Keep output formatting unchanged.',preserveOnCompaction:true});
    }
    for (let n=0; n<64; n++) {
      const id = 'historical-' + process.pid + '-' + n;
      history.push({role:'assistant',content:'',toolCalls:[{id,name:'read_file',arguments:{path:'notes.txt'}}]},
        {role:'tool',toolCallId:id,content:'Prior inspection ' + n + ' ' + 'context '.repeat(64)});
    }
  }
  registry.register({
    definition:{name:'read_file',description:'Inspect an interrupted output',parameters:{type:'object',properties:{}}},
    handler: async () => {
      await fs.readFile(path.join(root,'result.txt'),'utf8');
      process.exit(74);
    },
  });
  const resumed = new Harness({
    context:{systemPrompt:'Recovery interruption',tools:registry.getDefinitions()},
    memoryDisabled:true,skipPermissionChecks:true,loop:{maxRounds:2},sessionId:'restart',sessionDir:dir,
    workspaceRoot:root,workspaceLock:{lockedRoot:root,referenceReads:[]},
  },new ToolExecutor(registry));
  await resumed.run('继续',async messages => {
    const context = JSON.stringify(messages);
    if (!context.includes('Inspect these workspace paths')) throw Error('Target lost');
    if (compact && (!context.includes('Keep output formatting unchanged.') ||
        !context.includes('result.txt') || (context.match(/<resume-checkpoint>/g) ?? []).length !== 1 ||
        messages.length >= 128)) throw Error('Invalid compact history: ' + JSON.stringify({
          constraint:context.includes('Keep output formatting unchanged.'),target:context.includes('result.txt'),
          summaries:(context.match(/<resume-checkpoint>/g) ?? []).length,length:messages.length,
          users:messages.filter(m=>m.role==='user').map(m=>String(m.content).slice(0,50)),
        }));
    if (compact) await fs.writeFile(historyFile, JSON.stringify(messages.filter(m => m.role !== 'system')));
    return {content:'',finishReason:'tool_calls',usage:{inputTokens:16,outputTokens:10,totalTokens:26,provider:'local'},
      toolCalls:[{id:'inspect',name:'read_file',arguments:{path:'result.txt'}}]};
  },undefined,compact ? history : undefined);
  throw Error('Expected an interrupted read');
}
registry.register({
  definition: { name: phase === 'command' ? 'run_command' : 'write_file', description: 'Write a receipt', parameters: { type: 'object', properties: {} } },
  handler: async () => {
    if (phase === 'before') process.exit(70);
    await fs.appendFile(path.join(root, target), 'effect\n');
    if (phase === 'after' || phase === 'source' || phase === 'command') process.exit(71);
    return { success: true, output: 'unique-receipt-751' };
  },
});
const harness = new Harness({
  context: { systemPrompt: 'test', tools: registry.getDefinitions() },
  loop: { maxRounds: 4 }, memoryDisabled: true, skipPermissionChecks: true, skipCompletionGate: true,
  sessionId: 'restart', sessionDir: dir, workspaceRoot: root, workspaceLock: { lockedRoot: root, referenceReads: [] },
}, new ToolExecutor(registry));

let n = 0;
await harness.run('Create ' + target + ' in this project and provide the receipt. If the file already exists, preserve it and return its exact contents.', async () => {
  if (n++) process.exit(72);
  return {
    content: '', finishReason: 'tool_calls',
    usage: { inputTokens: 16, outputTokens: 10, totalTokens: 26, provider: 'local' },
    toolCalls: phase === 'command'
      ? [{ id: 'launch', name: 'run_command', arguments: { command: 'queue private-job-tag' } }]
      : [{ id: 'once', name: 'write_file', arguments: { path: target, content: 'effect' } }],
  };
});
throw new Error('Expected a forced exit');
