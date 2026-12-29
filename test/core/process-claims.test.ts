import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { withStoreClaim } from '../../src/core/process-claims.js';

describe('process claim contention', () => {
  it('never enters a cancelled or expired transaction, and releases the next waiter', async () => {
    const file = path.join(tmpdir(), randomUUID());
    const apply = vi.fn(async () => 'applied');
    const controller = new AbortController();
    await withStoreClaim(file, async () => {
      const blocked = withStoreClaim(file, apply, {timeoutMs:60_000, signal:controller.signal});
      controller.abort();
      await expect(blocked).rejects.toMatchObject({name:'AbortError'});
      await expect(withStoreClaim(file, apply, {timeoutMs:10})).rejects.toThrow(/超时/);
      expect(apply).not.toHaveBeenCalled();
    });
    await expect(withStoreClaim(file, apply, {signal:controller.signal})).rejects.toMatchObject({name:'AbortError'});
    await expect(withStoreClaim(file, apply)).resolves.toBe('applied');
    expect(apply).toHaveBeenCalledOnce();
  });
});
