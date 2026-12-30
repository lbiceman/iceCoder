import { describe, expect, it } from 'vitest';
import type { IPty } from 'node-pty';
import { disableConptyConsoleListAgent, releasePty } from '../../src/tools/interactive-shell-manager.js';

function fakePty(agent?: Record<string, unknown>): IPty {
  return { _agent: agent } as unknown as IPty;
}

describe('disableConptyConsoleListAgent', () => {
  it('releases a native ConPTY stopped before first output without draining pending input',()=>{
    let native = 0, ordinary = 0;
    const proc=Object.assign(fakePty({_getConsoleProcessList:()=>{},_useConpty:true,kill:()=>native++}),
      {_isReady:false,_deferreds:['pending input'],kill:()=>ordinary++});
    releasePty(proc,'win32');
    expect([native,ordinary,proc._deferreds.length]).toEqual([1,0,0]);
    releasePty(proc,'linux');
    proc._isReady=true;
    releasePty(proc,'win32');
    expect([native,ordinary]).toEqual([1,2]);
  });
  it('replaces the console list fork with an empty list on win32', async () => {
    const original = () => Promise.resolve([123]);
    const agent: Record<string, unknown> = { _getConsoleProcessList: original };
    expect(disableConptyConsoleListAgent(fakePty(agent), 'win32')).toBe(true);
    expect(agent._getConsoleProcessList).not.toBe(original);
    await expect((agent._getConsoleProcessList as () => Promise<number[]>)()).resolves.toEqual([]);
  });

  it('leaves non-Windows ptys untouched', () => {
    const original = () => Promise.resolve([123]);
    const agent: Record<string, unknown> = { _getConsoleProcessList: original };
    expect(disableConptyConsoleListAgent(fakePty(agent), 'linux')).toBe(false);
    expect(agent._getConsoleProcessList).toBe(original);
  });

  it('is a no-op when node-pty internals change', () => {
    expect(disableConptyConsoleListAgent(fakePty(undefined), 'win32')).toBe(false);
    expect(disableConptyConsoleListAgent(fakePty({}), 'win32')).toBe(false);
  });
});
