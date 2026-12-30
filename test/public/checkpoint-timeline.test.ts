import { describe, expect, it, vi } from 'vitest';
import { createCheckpointTimeline } from '../../src/public/js/models/checkpoint-timeline.ts';

function fixture() {
  let session = 'one';
  const replies: Array<(value: Response) => void> = [];
  const onChange = vi.fn();
  // 模拟无法中止的传输，确保失效检查也能独立阻止陈旧结果。
  const request = vi.fn(() => new Promise<Response>(resolve => replies.push(resolve)));
  const timeline = createCheckpointTimeline({
    activeSession: () => session, request, onChange, onError: vi.fn(),
  });
  return { timeline, request, onChange, replies, switchSession: () => { session = 'two'; } };
}

describe('会话检查点时间轴', () => {
  it('较晚返回的老请求和回滚清理前的请求都不能覆盖新快照', async () => {
    const { timeline, replies, onChange } = fixture();
    const first = timeline.refresh();
    const second = timeline.refresh();
    replies[1](Response.json({ entries: [{ messageId: 'new', isCursor: true, isRestoredCursor: true }] }));
    await second;
    replies[0](Response.json({ entries: [{ messageId: 'old' }] }));
    await first;
    expect(timeline.isSnapshotRestoreHidden('new')).toBe(true);
    expect(timeline.hasSnapshotCheckpoint('old')).toBe(false);
    const third = timeline.refresh();
    timeline.reset();
    replies[2](Response.json({ entries: [{ messageId: 'old' }] }));
    await third;
    expect(timeline.getSnapshotCheckpointEntries()).toEqual([]);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('同一章节详情合并请求，切会话后不再写入旧的详情或文件差异', async () => {
    const { timeline, request, replies, switchSession } = fixture();
    const callback = vi.fn();
    const first = timeline.load('detail', '/scene', callback);
    const duplicate = timeline.load('detail', '/scene', callback);
    const diff = timeline.load('diff', '/diff', callback);
    expect(request).toHaveBeenCalledTimes(2);
    switchSession();
    replies.forEach(reply => reply(Response.json({ sealed: true })));
    await Promise.all([first, duplicate, diff]);
    expect(callback).not.toHaveBeenCalled();
  });

  it('接口临时失败保留当前文件列表，切会话后不得复用', async () => {
    const { timeline, replies, switchSession } = fixture();
    const first = timeline.refresh();
    replies[0](Response.json({ entries: [], changedFiles: [{ path: 'src\\x.ts\ninvalid' }] }));
    await first;
    const second = timeline.refresh();
    replies[1](new Response(null, { status: 503 }));
    await second;
    expect(timeline.state().files[0].path).toBe('src/x.ts');
    switchSession();
    timeline.reset(true);
    expect(timeline.state().files).toEqual([]);
  });
});
