import { describe, expect, it } from 'vitest';
import { createBrowserTool } from '../../src/tools/builtin/browser-tool.js';
import { isConcurrencySafe, isReadOnly } from '../../src/tools/tool-metadata.js';
import { resolveToolPermission } from '../../src/harness/harness-permission-runtime.js';
import { redactToolArguments } from '../../src/tools/tool-argument-redaction.js';

describe('sidebar browser tool', () => {
  it('serializes browser calls and respects interaction permissions', () => {
    expect(isConcurrencySafe('browser')).toBe(false);
    expect(isReadOnly('browser')).toBe(false);
    for (const action of ['click', 'fill', 'submit', 'unknown']) {
      const call = { id: 'call', name: 'browser', arguments: { action } };
      expect(resolveToolPermission(call, []).permission).toBe('confirm');
    }
    for (const action of ['snapshot', 'console']) {
      const call = { id: 'call', name: 'browser', arguments: { action } };
      expect(resolveToolPermission(call, []).permission).toBe('allow');
      expect(resolveToolPermission(call, [{ pattern: 'browser', permission: 'deny' }]).permission).toBe('deny');
    }
  });
  it('does not accept scripts, credentials, malformed actions or an absent desktop transport', async () => {
    const { handler } = createBrowserTool('chat');
    for (const args of [
      { action:'eval', code:'alert(1)' }, { action:'open', url:'javascript:alert(1)' },
      { action:'open', url:'file:///test' }, { action:'open', url:'https://u:p@example.com' },
      { action:'click' }, { action:'fill', ref:'a-1', text:'x'.repeat(4097) }, { action:'scroll' },
    ]) expect(await handler(args)).toMatchObject({success:false});
    expect(await handler({action:'snapshot'}, undefined, AbortSignal.abort())).toMatchObject({success:false});
  });
  it('keeps the real arguments out of recorded input and URLs without modifying the actual call', () => {
    const args = { action:'fill', text:'private value', ref:'a-1', url:'https://example.com/order?token=test#private' };
    expect(redactToolArguments('browser', args)).toEqual({
      action: 'fill', text:'[redacted]', ref:'a-1', url:'https://example.com/order',
    });
    expect(args.text).toBe('private value');
    expect(args.url).toContain('token=test');
  });
});
