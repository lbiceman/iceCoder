import { afterEach, expect, it, vi } from 'vitest';
import { copyFlowRecords, indexFlowRecords, createFlowPersistence } from '../../src/public/js/models/flow-snapshot.ts';

afterEach(() => { vi.useRealTimers(); });

it('gives live records their own arrays and builds safe indexes for duplicate and unusual tool IDs', () => {
  const round = {iteration:1, toolCallIds:['__proto__'], branchReasons:['retry']};
  const records = copyFlowRecords([round, null, []], [null,{toolCallId:'__proto__'}, {toolCallId:'__proto__',status:'done'}]);
  round.toolCallIds.pop();
  expect(records.rounds).toHaveLength(1);
  expect(records.rounds[0].toolCallIds).toEqual(['__proto__']);
  const index = indexFlowRecords(records);
  expect(index.uniqueToolCallCount).toBe(1);
  expect(index.toolRecordById.__proto__.status).toBe('done');
  expect(index.roundRecordByIteration['1']).toBe(records.rounds[0]);
});

it('persists during constant activity, flushes immediately and isolates handler changes', () => {
  vi.useFakeTimers();
  const save = vi.fn(), other = vi.fn(), warn = vi.fn();
  const sync = createFlowPersistence(warn);
  sync.registerFlowPersist(save);
  for (let i=0;i<20;i++) {
    sync.scheduleFlowPersist();
    vi.advanceTimersByTime(100);
  }
  expect(save).toHaveBeenCalledOnce();
  sync.scheduleFlowPersist();
  sync.flushFlowPersist();
  sync.scheduleFlowPersist();
  sync.registerFlowPersist(other);
  vi.advanceTimersByTime(3000);
  expect(save).toHaveBeenCalledTimes(2);
  expect(other).not.toHaveBeenCalled();
  sync.registerFlowPersist(()=>{throw Error('storage quota');});
  sync.scheduleFlowPersist();
  vi.advanceTimersByTime(250);
  expect(warn).toHaveBeenCalledOnce();
});
