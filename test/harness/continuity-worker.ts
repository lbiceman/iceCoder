// Child process for fault injection. Only run on the fixture created by continuity.test.ts.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Harness } from '../../src/harness/harness.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';

const [dir, phase] = process.argv.slice(2);
const root = path.join(dir, 'workspace');
const target = phase === 'source' ? 'module.ts' : 'result.txt';
await fs.access(path.join(dir, 'fixture.flag'));
const registry = new ToolRegistry();
if (phase === 'during-read') {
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
    if (!JSON.stringify(messages).includes('Inspect these workspace paths')) throw Error('Target lost');
    return {content:'',finishReason:'tool_calls',usage:{inputTokens:16,outputTokens:10,totalTokens:26,provider:'local'},
      toolCalls:[{id:'inspect',name:'read_file',arguments:{path:'result.txt'}}]};
  });
  throw Error('Expected an interrupted read');
}
registry.register({
  definition: { name: 'write_file', description: 'Write a receipt', parameters: { type: 'object', properties: {} } },
  handler: async () => {
    if (phase === 'before') process.exit(70);
    await fs.appendFile(path.join(root, target), 'effect\n');
    if (phase === 'after' || phase === 'source') process.exit(71);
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
    toolCalls: [{ id: 'once', name: 'write_file', arguments: { path: target, content: 'effect' } }],
  };
});
throw new Error('Expected a forced exit');
