import { sessionContextWriteEpoch } from '../../harness/session-context-write-gate.js';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { RegisteredTool } from '../types.js';
import { DEFAULT_MEMORY_DIR } from '../../memory/file-memory/memory-config.js';
import { getMemoryTelemetry } from '../../memory/file-memory/memory-telemetry.js';
import { validatePathWithSymlink } from '../../memory/file-memory/memory-security.js';
import { workspaceMemoryPrefix } from '../../memory/file-memory/memory-workspace-filter.js';
import { writeFileAtomic } from '../../memory/file-memory/atomic-write.js';
import { afterMemoryMarkdownWritten, assertAgentMemoryWriteAllowed,
  sanitizeMemoryContentBeforeWrite } from '../../memory/file-memory/memory-write-pipeline.js';

/** Application storage only. No caller-controlled directory, filename, frontmatter or shell. */
export function createRememberProjectTool(workspace: string, sessionId: string): RegisteredTool {
  const topics = new Set<string>();
  return {
    definition: {
      name: 'remember_project',
      description: 'Save one explicitly requested durable fact for this workspace only. Use a short stable topic and a self-contained fact. No credentials, commands, private data or transient progress. Does not modify project files.',
      parameters: {
        type: 'object', additionalProperties: false, required: ['topic','fact'],
        properties: { topic: {type:'string', maxLength:80}, fact: {type:'string', maxLength:1200} },
      },
    },
    handler: async (args, _out, signal) => {
      const started = Date.now();
      const fail = (error: string) => ({ success: false, output: '', error });
      const clean = (value: unknown) => typeof value === 'string'
        ? value.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').replace(/[<>\[\]`]/g, '').trim() : '';
      const topic = clean(args.topic);
      const fact = clean(args.fact);
      const prefix = workspaceMemoryPrefix(workspace);
      if (!prefix || !topic || topic.length > 80 || !fact || fact.length > 1200) return fail('Invalid topic or fact.');
      if (sanitizeMemoryContentBeforeWrite(topic + '\n' + fact).redacted) return fail('Sensitive data cannot be saved.');
      const dir = path.resolve(process.env.ICE_MEMORY_DIR || DEFAULT_MEMORY_DIR);
      const name = prefix + 'fact-' + createHash('sha256').update(topic.normalize('NFKC').toLowerCase()).digest('hex').slice(0, 20) + '.md';
      const content = [
        '---', 'name: ' + topic, 'description: ' + fact.slice(0, 180), 'type: project',
        'memoryCategory: project_convention', 'level: project_fact', 'source: user',
        'confidence: 1', 'evidenceStrength: explicit', 'createdAt: ' + new Date().toISOString(),
        '---', '', fact, '',
      ].join('\n');
      const epoch = sessionContextWriteEpoch(sessionId);
      const checkGuard = () => assertAgentMemoryWriteAllowed(path.join(dir, name), { sessionId, content, explicitProjectTool: true });
      const denied = checkGuard();
      if (denied) return fail(denied);
      if (!topics.has(name) && topics.size >= 4) return fail('Only four distinct topics can be saved in one turn.');
      topics.add(name);
      signal?.throwIfAborted();
      await fs.mkdir(dir, { recursive: true });
      const dest = await validatePathWithSymlink(name, dir);
      signal?.throwIfAborted();
      await writeFileAtomic(dest, content, 'utf-8', () => !signal?.aborted
        && epoch === sessionContextWriteEpoch(sessionId) && !checkGuard());
      await afterMemoryMarkdownWritten(dest, content);
      await getMemoryTelemetry().logStore(Date.now() - started).catch(() => {});
      return {success: true, effect: 'local_change', output: 'Saved workspace memory. No project files modified.',
        receipt: {target: name, summary:'Workspace memory saved'}};
    },
  };
}
