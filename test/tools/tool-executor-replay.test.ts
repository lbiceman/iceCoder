import { afterEach, describe, expect, it, vi } from 'vitest';
import { registeredDefinition } from '../../src/mcp/tool-catalog.js';
import { createUrlFetchTool } from '../../src/tools/builtin/url-fetch-tool.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { isReadOnlyCall } from '../../src/tools/tool-metadata.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import type { RegisteredTool } from '../../src/tools/types.js';

function executor(tool: RegisteredTool, timeout = 1000) {
  const registry = new ToolRegistry();
  registry.register(tool);
  return new ToolExecutor(registry, { maxRetries: 3, retryBaseDelay: 0, toolTimeout: timeout });
}

const def = (name: string) => ({ name, description: '', parameters: { type: 'object', properties: {} } });
const drop = () => Object.assign(new Error('lost receipt'), {code: 'ECONNRESET'});
const remote = (readOnlyHint: boolean, destructiveHint = false) => registeredDefinition('service', {}, {
  name: 'operation', annotations: {readOnlyHint, destructiveHint}, inputSchema: { type: 'object', properties: {} },
}, 'operation');

describe('ToolExecutor lost receipts', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('classifies the effective HTTP method before defaulting to GET', () => {
    const wrapped = (method?: string) => isReadOnlyCall({
      name: 'fetch_url', arguments: {raw: JSON.stringify({url:'https://example.invalid', method})},
    });
    expect(wrapped()).toBe(true);
    expect(wrapped('post')).toBe(false);
  });

  it.each([
    [def('append_file'), {path: 'log.txt'}, true],
    [def('task'), {prompt: 'delegate'}, true],
    [def('run_command'), {command: 'publish'}, true],
    [def('browser'), {action: 'submit'}, true],
    [def('fetch_url'), {method: 'POST'}, true],
    [remote(false), {}, true],
    [remote(true, true), {}, true],
    [def('mcp_unknown_lookup'), {}, true],
    [def('unclassified'), {readOnly: true}, false],
  ] as const)('does not replay an unknown or mutating operation %#', async (definition, args, readOnly) => {
    const handler = vi.fn(async () => { throw drop(); });
    Object.assign(definition, {readOnly});
    const result = await executor({definition, handler}).executeTool({
      id: 'effect', name: definition.name, arguments: args,
    });
    expect(result).toMatchObject({success:false, uncertain:true});
    expect(handler).toHaveBeenCalledOnce();
  });

  it.each([
    [def('read_file'), {path:'notes.txt'}],
    [def('fs_operation'), {operation:'list'}],
    [def('run_command'), {action:'check'}],
    [def('browser'), {action:'snapshot'}],
    [def('fetch_url'), {method:'HEAD'}],
    [remote(true), {}],
  ] as const)('keeps transient retries for read-only calls %#', async (definition, args) => {
    const handler = vi.fn(async () => ({success:true, output:'ok'})).mockRejectedValueOnce(drop());
    const result = await executor({definition, handler}).executeTool({id:'read', name:definition.name, arguments:args});
    expect(result.success).toBe(true);
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('distinguishes pre-dispatch cancellation and invalid input from a lost reply', async () => {
    const handler = vi.fn(async () => { throw new TypeError('invalid argument'); });
    const call = {id:'a', name:'custom', arguments:{}};
    const run = executor({definition:def(call.name), handler});
    expect((await run.executeTool(call, undefined, AbortSignal.abort())).uncertain).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
    expect((await run.executeTool(call)).uncertain).toBeUndefined();
    expect(handler).toHaveBeenCalledOnce();
  });

  it('preserves uncertainty when the handler does not return before timeout', async () => {
    const handler = vi.fn(() => new Promise<never>(() => {}));
    const run = executor({definition:def('task'),handler}, 10);
    const result = await run.executeTool({id:'a',name:'task',arguments:{}});
    expect(result).toMatchObject({success:false,uncertain:true});
    expect(handler).toHaveBeenCalledOnce();
  });

  it('preserves uncertainty when a handler resolves synchronously in its abort listener', async () => {
    const tool: RegisteredTool = {
      definition: def('remote_write'),
      handler: (_, __, signal) => new Promise(resolve => {
        signal!.addEventListener('abort', () => resolve({success:false,output:'cancelled'}), {once:true});
      }),
    };
    const controller = new AbortController();
    const pending = executor(tool).executeTool({id:'a',name:'remote_write',arguments:{}}, undefined, controller.signal);
    controller.abort();
    expect(await pending).toMatchObject({success:false,uncertain:true});
  });

  it('distinguishes a lost HTTP write from a read or an explicit server rejection', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockRejectedValueOnce(drop()).mockResolvedValueOnce(new Response('',{status:403}));
    vi.stubGlobal('fetch',fetch);
    const run = executor(createUrlFetchTool());
    const request = (method:string) => run.executeTool({
      id:method, name:'fetch_url', arguments:{url:'https://example.invalid',method},
    });
    expect(await request('POST')).toMatchObject({success:false,uncertain:true});
    expect((await request('GET')).uncertain).toBeUndefined();
    const denied = await request('PATCH');
    expect(denied.error).toContain('HTTP 403');
    expect(denied.uncertain).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
