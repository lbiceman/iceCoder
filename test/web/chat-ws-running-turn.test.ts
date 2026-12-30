import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRunningTurn,
  ensureRunningTurn,
  foldStepIntoRunningTurn,
  getProcessingSessionIds,
  getRunningTurn,
  hasBusySessionRun,
  snapshotRunningTurn,
} from '../../src/web/chat-ws-running-turn.js';
import {
  sessionAbortControllers,
  sessionProcessing,
} from '../../src/web/chat-ws-runtime.js';

afterEach(() => {
  for (const sid of ['rt-stream', 'rt-tool', 'rt-final', 'rt-busy', 'rt-plan']) {
    clearRunningTurn(sid);
    sessionProcessing.delete(sid);
    sessionAbortControllers.delete(sid);
  }
});

describe('chat-ws-running-turn', () => {
  it('保留对应节点的动作，恢复时工具结果和验收失败不会显示旧动作', () => {
    for (const [step, expected] of [
      [{type:'execution_plan_init'}, 'planning'],
      [{type:'execution_plan_update',patch:{stepPatches:[{status:'running'}]}}, 'executing'],
      [{type:'tool_confirm'}, 'tool_confirm'],
      [{type:'tool_call',toolName:'read_file'}, 'tool_calling'],
      [{type:'tool_result',toolName:'read_file',toolSuccess:true}, 'running'],
      [{type:'stream_delta',delta:'ok'}, 'streaming'],
      [{type:'stream_retry_discard'}, 'recovering'],
      [{type:'compaction'}, 'restoring'],
      [{type:'final',stopReason:'model_done',completionStatus:'failed'}, 'error'],
    ]) {
      foldStepIntoRunningTurn('rt-plan',step);
      expect(snapshotRunningTurn('rt-plan')?.petState).toBe(expected);
    }
  });
  it('fold stream_delta 累积文本并切 petState=streaming', () => {
    foldStepIntoRunningTurn('rt-stream', { type: 'stream_delta', delta: '你' });
    foldStepIntoRunningTurn('rt-stream', { type: 'stream_delta', delta: '好' });
    const snap = snapshotRunningTurn('rt-stream');
    expect(snap?.streamingText).toBe('你好');
    expect(snap?.petState).toBe('streaming');
  });

  it('fold reasoning_stream_delta 累积思考流并切 petState=running', () => {
    foldStepIntoRunningTurn('rt-stream', { type: 'reasoning_stream_delta', delta: '想' });
    foldStepIntoRunningTurn('rt-stream', { type: 'reasoning_stream_delta', delta: '一下' });
    expect(getRunningTurn('rt-stream')?.streamingReasoningText).toBe('想一下');
    expect(getRunningTurn('rt-stream')?.petState).toBe('running');
  });

  it('thinking 默认忙碌态是 running', () => {
    foldStepIntoRunningTurn('rt-stream', { type: 'thinking', content: '处理中' });
    expect(getRunningTurn('rt-stream')?.petState).toBe('running');
    expect(getRunningTurn('rt-stream')?.petBubble).toBe('处理中');
  });

  it('thinking / tool_progress 更新冰豆文案', () => {
    foldStepIntoRunningTurn('rt-stream', { type: 'thinking', content: '分析中' });
    expect(getRunningTurn('rt-stream')?.petBubble).toBe('分析中');
    foldStepIntoRunningTurn('rt-stream', { type: 'tool_progress', content: '写入文件' });
    expect(getRunningTurn('rt-stream')?.petState).toBe('tool_calling');
    expect(getRunningTurn('rt-stream')?.petStatusText).toBe('写入文件');
  });

  it('snapshot 是拷贝，改副本不影响原快照', () => {
    ensureRunningTurn('rt-stream');
    const a = snapshotRunningTurn('rt-stream');
    a!.toolTimeline.push({ toolName: 'x', detail: '', status: 'pending' });
    expect(getRunningTurn('rt-stream')?.toolTimeline).toEqual([]);
  });

  it('tool_call / tool_result 按 toolCallId 更新状态', () => {
    foldStepIntoRunningTurn('rt-tool', {
      type: 'tool_call',
      toolName: 'read_file',
      toolCallId: 'c1',
      toolArgs: { path: 'a.ts' },
    });
    foldStepIntoRunningTurn('rt-tool', {
      type: 'tool_result',
      toolName: 'read_file',
      toolCallId: 'c1',
      toolSuccess: true,
      toolOutput: 'ok',
    });
    const row = getRunningTurn('rt-tool')?.toolTimeline[0];
    expect(row?.status).toBe('success');
    expect(row?.toolCallId).toBe('c1');
  });

  it('final user_checkpoint / model_done 更新冰豆文案', () => {
    foldStepIntoRunningTurn('rt-final', { type: 'final', stopReason: 'user_checkpoint' });
    expect(getRunningTurn('rt-final')?.petState).toBe('user_checkpoint');
    foldStepIntoRunningTurn('rt-final', { type: 'final', stopReason: 'model_done' });
    expect(getRunningTurn('rt-final')?.petState).toBe('clap');
  });

  it('memory_event 召回并入切 petState=memory', () => {
    foldStepIntoRunningTurn('rt-stream', {
      type: 'memory_event',
      memoryKind: 'recall_coarse_hit',
      memoryDetail: '首轮已把记忆并入本回合提示：user_communi.md',
    });
    expect(getRunningTurn('rt-stream')?.petState).toBe('memory');
    expect(getRunningTurn('rt-stream')?.petBubble).toContain('记忆并入');
  });

  it('tool_call 之后 thinking 仍保持 petState=tool_calling', () => {
    foldStepIntoRunningTurn('rt-stream', { type: 'tool_call', toolName: 'read_file', toolArgs: { path: 'a.ts' } });
    foldStepIntoRunningTurn('rt-stream', { type: 'thinking', content: '继续' });
    expect(getRunningTurn('rt-stream')?.petState).toBe('tool_calling');
  });

  it('planEvents 超过 200 条会裁剪', () => {
    for (let i = 0; i < 205; i++) {
      foldStepIntoRunningTurn('rt-plan', { type: 'execution_plan_clear', i });
    }
    expect(getRunningTurn('rt-plan')?.planEvents.length).toBe(200);
  });

  it('hasBusySessionRun 覆盖 processing / abort / runningTurn 三路', () => {
    expect(hasBusySessionRun('rt-busy')).toBe(false);
    sessionProcessing.add('rt-busy');
    expect(hasBusySessionRun('rt-busy')).toBe(true);
    sessionProcessing.delete('rt-busy');
    sessionAbortControllers.set('rt-busy', new AbortController());
    expect(hasBusySessionRun('rt-busy')).toBe(true);
    sessionAbortControllers.delete('rt-busy');
    ensureRunningTurn('rt-busy');
    expect(hasBusySessionRun('rt-busy')).toBe(true);
    expect(getProcessingSessionIds()).toContain('rt-busy');
  });
});
