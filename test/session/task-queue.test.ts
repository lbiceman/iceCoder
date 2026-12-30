import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { TaskQueueManager, resetTaskQueueManagerForTests } from '../../src/session/task-queue.js';

describe('TaskQueueManager', () => {
  let tempDir: string;
  let manager: TaskQueueManager;

  beforeEach(async () => {
    resetTaskQueueManagerForTests();
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-queue-'));
    manager = new TaskQueueManager(tempDir);
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  it('enqueue ×3 preserves FIFO order with stable ids', async () => {
    await manager.enqueue('s1', { text: 'A', source: 'implicit' });
    await manager.enqueue('s1', { text: 'B', source: 'explicit' });
    await manager.enqueue('s1', { text: 'C', source: 'implicit' });

    const items = await manager.list('s1');
    expect(items.map((item) => item.text)).toEqual(['A', 'B', 'C']);
    expect(items.every((item) => typeof item.id === 'string' && item.id.length > 0)).toBe(true);
  });

  it('dequeue returns head and shortens queue', async () => {
    await manager.enqueue('s1', { text: 'A', source: 'implicit' });
    await manager.enqueue('s1', { text: 'B', source: 'implicit' });

    const first = await manager.dequeue('s1');
    expect(first?.text).toBe('A');

    const remaining = await manager.list('s1');
    expect(remaining.map((item) => item.text)).toEqual(['B']);
  });

  it('removeById removes only the requested item', async () => {
    const a = await manager.enqueue('s1', { text: 'A', source: 'implicit' });
    await manager.enqueue('s1', { text: 'B', source: 'implicit' });

    const removed = await manager.removeById('s1', a.id);
    expect(removed?.text).toBe('A');
    expect(await manager.list('s1')).toEqual([
      expect.objectContaining({ text: 'B' }),
    ]);
    expect(await manager.removeById('s1', 'missing')).toBeUndefined();
  });

  it('insertAt inserts at original index and clamps out-of-range', async () => {
    await manager.enqueue('s1', { text: 'A', source: 'implicit' });
    await manager.enqueue('s1', { text: 'C', source: 'implicit' });

    await manager.insertAt('s1', 1, { text: 'B', source: 'implicit' });
    expect((await manager.list('s1')).map((item) => item.text)).toEqual(['A', 'B', 'C']);

    await manager.insertAt('s1', 99, { text: 'D', source: 'explicit' });
    expect((await manager.list('s1')).map((item) => item.text)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('persists queue to disk and restores in a new manager instance', async () => {
    await manager.enqueue('s1', { text: 'persist me', source: 'implicit', messageId: 'm1' });

    const file = path.join(tempDir, 's1.task-queue.json');
    const raw = await fs.readFile(file, 'utf-8');
    expect(JSON.parse(raw)).toEqual([
      expect.objectContaining({ text: 'persist me', messageId: 'm1', source: 'implicit' }),
    ]);

    const restored = new TaskQueueManager(tempDir);
    expect((await restored.list('s1')).map((item) => item.text)).toEqual(['persist me']);
  });

  it('persists reasoningEffort and drops invalid values on restore', async () => {
    await manager.enqueue('s1', { text: 'hard', source: 'implicit', reasoningEffort: 'high' });
    const file = path.join(tempDir, 's1.task-queue.json');
    const onDisk = JSON.parse(await fs.readFile(file, 'utf-8')) as Array<{ reasoningEffort?: string }>;
    expect(onDisk[0]?.reasoningEffort).toBe('high');

    await fs.writeFile(file, JSON.stringify([
      { id: 'x', text: 'bad', source: 'implicit', enqueuedAt: 1, reasoningEffort: '!!!' },
    ]));
    const restored = new TaskQueueManager(tempDir);
    const item = (await restored.list('s1'))[0];
    expect(item?.text).toBe('bad');
    expect(item?.reasoningEffort).toBeUndefined();
  });

  it('starts from empty queue when file does not exist', async () => {
    expect(await manager.list('new-session')).toEqual([]);
  });

  it('多个实例同时修改同一会话不会覆盖或重复领取任务', async () => {
    const other = new TaskQueueManager(tempDir);
    const instances = [manager, other];
    await Promise.all(instances.map(m => m.load('s1')));
    const entries = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      instances[i % 2].enqueue('s1', { text: String(i), source: 'implicit' })));
    const received = await Promise.all(entries.map((_, i) => instances[i % 2].dequeue('s1')));
    expect(received.map(item => item?.id).sort()).toEqual(entries.map(item => item.id).sort());
    expect(await other.list('s1')).toEqual([]);
  });

  it('替换和删除失败不改变已保存的队列，重启后仍可领取原任务', async () => {
    const original = await manager.enqueue('s1', { text: 'first', source: 'implicit' });
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('no space'));
    try {
      await expect(manager.insertAt('s1', 0, { text: 'lost', source: 'implicit' })).rejects.toThrow('no space');
    } finally { rename.mockRestore(); }
    expect(await manager.list('s1')).toEqual([original]);
    expect(await fs.readdir(tempDir)).toEqual(['s1.task-queue.json']);
    const unlink = vi.spyOn(fs, 'unlink').mockRejectedValueOnce(new Error('busy'));
    try {
      await expect(manager.dequeue('s1')).rejects.toThrow('busy');
    } finally { unlink.mockRestore(); }
    expect(await manager.list('s1')).toEqual([original]);
    expect(await new TaskQueueManager(tempDir).dequeue('s1')).toEqual(original);
    expect(await manager.dequeue('s1')).toBeUndefined();
  });

  it.each(['[', '{}', '[null]'])('队列损坏时保留原件 %s', async raw => {
    const file = path.join(tempDir, 's1.task-queue.json');
    await fs.writeFile(file, raw);
    await expect(manager.enqueue('s1', { text: 'new', source: 'implicit' })).rejects.toThrow('任务队列文件损坏');
    expect(await fs.readFile(file, 'utf8')).toBe(raw);
  });

  it('clearSession removes memory and disk state', async () => {
    await manager.enqueue('s1', { text: 'A', source: 'implicit' });
    await manager.clearSession('s1');
    expect(await manager.list('s1')).toEqual([]);
    await expect(fs.access(path.join(tempDir, 's1.task-queue.json'))).rejects.toThrow();
  });

  it('并发 enqueue 不会丢项', async () => {
    await Promise.all([
      manager.enqueue('s1', { text: 'A', source: 'implicit' }),
      manager.enqueue('s1', { text: 'B', source: 'implicit' }),
      manager.enqueue('s1', { text: 'C', source: 'implicit' }),
      manager.enqueue('s1', { text: 'D', source: 'implicit' }),
    ]);
    const texts = (await manager.list('s1')).map((item) => item.text).sort();
    expect(texts).toEqual(['A', 'B', 'C', 'D']);
  });

  it('s1 与 s2 队列互不污染', async () => {
    await manager.enqueue('s1', { text: 'one', source: 'explicit' });
    await manager.enqueue('s2', { text: 'two', source: 'implicit' });
    await manager.enqueue('s1', { text: 'one-b', source: 'implicit' });

    expect((await manager.list('s1')).map((item) => item.text)).toEqual(['one', 'one-b']);
    expect((await manager.list('s2')).map((item) => item.text)).toEqual(['two']);
  });

  it('keeps the continuation flag through enqueue / insertAt / dequeue', async () => {
    await manager.enqueue('s1', { text: 'wake', source: 'implicit', continuation: true });
    await manager.insertAt('s1', 1, { text: 'wake-2', source: 'implicit', continuation: true });
    await manager.enqueue('s1', { text: 'plain', source: 'implicit' });
    expect((await manager.dequeue('s1'))?.continuation).toBe(true);
    expect((await manager.dequeue('s1'))?.continuation).toBe(true);
    expect(await manager.dequeue('s1')).not.toHaveProperty('continuation');
  });

  it('releases per-session operation chains once idle', async () => {
    await Promise.all(['a', 'b', 'c'].map((sid) => manager.enqueue(sid, { text: sid, source: 'implicit' })));
    await new Promise((r) => setTimeout(r, 0));
    expect(manager.pendingOpCount()).toBe(0);
  });
});
