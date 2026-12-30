import { describe, expect, it } from 'vitest';
import { parseHunk } from '../../src/public/js/views/review-diff.ts';

describe('Git diff line mapping', () => {
  const lines = [' keep', '-old', '-removed', '+new', '\\ No newline at end of file', ' end', '+more'];
  it('aligns unequal replacements without moving subsequent context or consuming lines for notes', () => {
    const rows = parseHunk(lines, 4, 6, true);
    expect(rows.map(([a, b]) => [a?.before, b?.after])).toEqual([
      [4, 6], [5, 7], [6, undefined], [7, 8], [undefined, 9],
    ]);
    expect(rows[1][1]?.note).toBe(lines[4]);
  });
  it('keeps the original patch order and both line numbers in unified mode', () => {
    const rows = parseHunk(lines, 4, 6, false);
    expect(rows.map(([a]) => a?.text)).toEqual([' keep', '-old', '-removed', '+new', ' end', '+more']);
    expect(rows[4][0]).toMatchObject({ before: 7, after: 8 });
  });
});
