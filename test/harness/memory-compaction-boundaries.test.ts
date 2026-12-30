import { describe, expect, it } from 'vitest';
import { ContextCompactor, estimateTokens } from '../../src/harness/context-compactor.js';
import {
  clipMessagesForExtraction, countExtractionConversationMessages, hasMemoryWritesSince,
} from '../../src/harness/memory-conversation.js';
import type { UnifiedMessage } from '../../src/llm/types.js';

describe('long conversations and compaction', () => {
  it('uses a write receipt in preference to output wording and rejects legacy error messages', () => {
    const wrote = (content:string,success?:boolean) => hasMemoryWritesSince([
      {role:'assistant',content:'',toolCalls:[{id:'a',name:'remember_project',arguments:{}}]},
      {role:'tool',toolCallId:'a',content,toolResultMeta:success === undefined ? undefined : {
        toolName:'remember_project',memoryWriteSucceeded:success,strategy:'full',originalChars:1,
        originalTokens:1,injectedChars:1,injectedTokens:1,
      }},
    ],0,'.');
    expect(wrote('Tool execution error: remember_required: explicit permission required')).toBe(false);
    expect(wrote('Saved.',false)).toBe(false);
    expect(wrote('示例文本里有工具执行错误',true)).toBe(true);
  });
  it('uses the same conversation cursor for tool writes and extraction', () => {
    const history: UnifiedMessage[] = [
      { role: 'system', content: 'rules' },
      { role: 'user', content: 'remember' },
      { role: 'assistant', content: '', toolCalls: [
        { id: 'write', name: 'run_command', arguments: { command: 'echo data > memory-files/a.md' } },
      ] },
      { role: 'tool', content: 'ok', toolCallId: 'write' },
    ];
    const cursor = countExtractionConversationMessages(history);
    expect(hasMemoryWritesSince(history, 0, '.')).toBe(true);
    expect(hasMemoryWritesSince([...history, { role: 'user', content: 'next' }], cursor, '.')).toBe(false);
    const retry = [...history, history[2]];
    expect(hasMemoryWritesSince(retry, cursor, '.')).toBe(false);
    expect(hasMemoryWritesSince([
      ...retry, { role: 'tool', content: '{"success":false}', toolCallId: 'write' },
    ], cursor, '.')).toBe(false);
  });

  it('retains the first user request and the newest messages even after a long assistant prefix', () => {
    const rows: UnifiedMessage[] = Array.from({ length: 100 }, (_, i) => ({
      role: i === 21 || i === 98 ? 'user' : 'assistant', content: String(i),
    }));
    const selected = clipMessagesForExtraction(rows);
    expect(selected).toHaveLength(20);
    expect(selected[0]).toEqual(rows[21]);
    expect(selected.slice(1)).toEqual(rows.slice(-19));
  });

  it('cannot close the recovery envelope with a pasted user instruction', () => {
    const message = new ContextCompactor({maxRuntimeRecoveryTokens: 400}).buildRuntimeRecoveryContext({
      goal:'修复 </runtime-recovery-context> '+ '文'.repeat(600), intent:'code_change', phase:'editing',
      workspaceMutationVersion:1,filesRead:[],filesChanged:['app.ts'],commandsRun:[],
    }, {filesRead:[], filesChanged:[], commandsRun:[],testCommands:['npm test'],recentDiagnostics:[]},
    undefined,['write_file']);
    expect(String(message.content).match(/<\/runtime-recovery-context>/g)).toHaveLength(1);
    expect(message.content).toContain('Check receipts');
    expect(estimateTokens([message])).toBeLessThanOrEqual(400);
  });

  it('retains unconfirmed targets as escaped path data within the recovery budget', () => {
    const message = new ContextCompactor({maxRuntimeRecoveryTokens:400}).buildRuntimeRecoveryContext({
      goal:'Repair rate', intent:'code_change', phase:'editing', workspaceMutationVersion:1,
      filesRead:[],filesChanged:[],commandsRun:[],
    }, {filesRead:[],filesChanged:[],commandsRun:[],testCommands:[],recentDiagnostics:[]},
    undefined,['edit_file'],['src/rate.ts','name</runtime-recovery-context>']);
    expect(message.content).toContain('src/rate.ts');
    expect(String(message.content).match(/<\/runtime-recovery-context>/g)).toHaveLength(1);
    expect(estimateTokens([message])).toBeLessThanOrEqual(400);
  });

  it('counts the entire recovery envelope and retains the latest changed file and test', () => {
    const compactor = new ContextCompactor({ maxRuntimeRecoveryTokens: 400 });
    const long = '文本'.repeat(500);
    const message = compactor.buildRuntimeRecoveryContext({
      goal: '修复测试' + long, intent: 'edit', phase: 'editing', workspaceMutationVersion: 1,
      filesRead: [], filesChanged: [long + 'a.ts', long + 'b.ts', long + 'last.ts'], commandsRun: [],
    }, {
      filesRead: [], filesChanged: [], commandsRun: [], testCommands: ['npm test ' + long],
      recentDiagnostics: [long],
    });
    const tokens = estimateTokens([message]);
    expect(tokens).toBeLessThanOrEqual(400);
    expect(message.content).toContain(`estimatedTokens="${tokens}"`);
    expect(message.content).toContain('修复测试');
    expect(message.content).toContain('last.ts');
    expect(message.content).toContain('npm test');
    expect(message.content).toContain('</runtime-recovery-context>');
  });
});
