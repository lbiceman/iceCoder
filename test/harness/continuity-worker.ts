// Child process for fault injection. Only run on the fixture created by continuity.test.ts.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Harness } from '../../src/harness/harness.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';

const [dir, phase] = process.argv.slice(2);
const root = path.join(dir, 'workspace');
await fs.access(path.join(dir, 'fixture.flag'));
const registry = new ToolRegistry();
registry.register({
  definition: { name: 'write_file', description: 'Write a receipt', parameters: { type: 'object', properties: {} } },
  handler: async () => {
    if (phase === 'before') process.exit(70);
    await fs.appendFile(path.join(root, 'result.txt'), 'effect\n');
    if (phase === 'after') process.exit(71);
    return { success: true, output: 'unique-receipt-751' };
  },
});
const harness = new Harness({
  context: { systemPrompt: 'test', tools: registry.getDefinitions() },
  loop: { maxRounds: 4 }, memoryDisabled: true, skipPermissionChecks: true, skipCompletionGate: true,
  sessionId: 'restart', sessionDir: dir, workspaceRoot: root, workspaceLock: { lockedRoot: root, referenceReads: [] },
}, new ToolExecutor(registry));

let n = 0;
await harness.run('Create result.txt in this project and provide the receipt', async () => {
  if (n++) process.exit(72);
  return {
    content: '', finishReason: 'tool_calls',
    usage: { inputTokens: 16, outputTokens: 10, totalTokens: 26, provider: 'local' },
    toolCalls: [{ id: 'once', name: 'write_file', arguments: { path: 'result.txt', content: 'effect' } }],
  };
});
throw new Error('Expected a forced exit');
