/**
 * MCPClient 工具级 JSON-RPC 错误不应抛异常（Puppeteer navigate 失败等）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({
  spawn: spawnMock,
}));

import { MCPClient } from '../../src/mcp/mcp-client.js';

function createFakeProcess() {
  const proc = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin.once('finish', () => {
    queueMicrotask(() => proc.emit('exit', 0, null));
  });
  proc.kill = vi.fn(() => {
    queueMicrotask(() => proc.emit('exit', 0, null));
    return true;
  });
  return proc;
}

describe('MCPClient callTool JSON-RPC 错误', () => {
  let fakeProc: ReturnType<typeof createFakeProcess>;

  beforeEach(() => {
    fakeProc = createFakeProcess();
    spawnMock.mockReturnValue(fakeProc);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('cancels one in-flight request, ignores its late reply and keeps other requests alive', async () => {
    const client = new MCPClient('cancel-test', {command:'node',args:['fake.js']});
    const requests: number[] = [];
    const cancelled: number[] = [];
    const reply = (id: number, result: unknown) =>
      fakeProc.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result}) + '\n');
    fakeProc.stdin.on('data', chunk => {
      const rpc = JSON.parse(String(chunk));
      if (rpc.method === 'server/discover') {
        fakeProc.stdout.write(JSON.stringify({jsonrpc:'2.0',id:rpc.id,error:{code:-32601,message:'unsupported'}}) + '\n');
      } else if (rpc.method === 'initialize') {
        reply(rpc.id, {protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'test',version:'1'}});
      } else if (rpc.method === 'tools/call') requests.push(rpc.id);
      else if (rpc.method === 'notifications/cancelled') cancelled.push(rpc.params.requestId);
    });
    await client.start();
    try {
      const token = new AbortController();
      const first = client.callTool('slow', {}, token.signal);
      const second = client.callTool('fast', {});
      token.abort();
      await expect(first).rejects.toMatchObject({name:'AbortError'});
      expect(cancelled).toEqual([requests[0]]);
      reply(requests[0], {content:[{type:'text',text:'late'}]});
      reply(requests[1], {content:[{type:'text',text:'current'}]});
      expect((await second).content[0]?.text).toBe('current');
      expect(client.isReady).toBe(true);
      await expect(client.callTool('pre-aborted', {}, token.signal)).rejects.toMatchObject({name:'AbortError'});
      expect(requests).toHaveLength(2);
    } finally { await client.stop(); }
  });

  it('initialize 后 tools/call 返回 JSON-RPC error → MCPToolResult.isError，不抛异常', async () => {
    const client = new MCPClient('puppeteer', { command: 'node', args: ['x.js'] });
    const startPromise = client.start();

    fakeProc.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
        const request = JSON.parse(line) as { id?: number; method?: string };
        if (request.id != null && request.method === 'server/discover') {
          fakeProc.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32601, message: 'Method not found' },
          }) + '\n');
        } else if (request.id != null && request.method === 'initialize') {
          fakeProc.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'test', version: '1' } },
          }) + '\n');
        } else if (request.id != null && request.method === 'tools/call') {
          fakeProc.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32603, message: 'net::ERR_CONNECTION_CLOSED at https://example.com/' },
          }) + '\n');
        }
      }
    });

    await startPromise;

    const result = await client.callTool('puppeteer_navigate', { url: 'https://example.com/' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/ERR_CONNECTION_CLOSED/);

    await client.stop();
  });
});
