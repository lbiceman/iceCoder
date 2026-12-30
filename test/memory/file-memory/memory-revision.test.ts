import { describe, it, expect } from 'vitest';
import { logicalMemoryMtime, recordMemoryRecall } from '../../../src/memory/file-memory/memory-revision.js';

describe('recall statistics are independent of content revisions', () => {
  it.each(['\n','\r\n'])('preserves body and revision through repeated reads, using %j', newline => {
    const original = ['---','name: test','recallCount: 3','---','','Example:','recallCount: 41','lastRecalledAt: text'].join(newline);
    const first = recordMemoryRecall(original, 100, 2, 'yesterday');
    const next = recordMemoryRecall(first, 200, 3, 'today');
    expect(logicalMemoryMtime(next, 300)).toBe(100);
    expect(logicalMemoryMtime(next.replace('Example', 'Correction'), 400)).toBe(400);
    expect(logicalMemoryMtime(next.replace('name: test', 'name: new'), 500)).toBe(500);
    expect(next).toContain('recallCount: 8' + newline + 'lastRecalledAt: today');
    expect(next.split('---')[2]).toBe(original.split('---')[2]);
  });
  it('leaves Markdown without frontmatter unchanged', () => {
    const raw = 'Topic\n---\nrecallCount: 7\n---\nmore';
    expect(recordMemoryRecall(raw, 100, 2, 'today')).toBe(raw);
  });
});
