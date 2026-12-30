import { expect, it, vi } from 'vitest';
import { sessionResource } from '../../src/public/js/models/session-resource';
import { latestThinkingLine } from '../../src/public/js/views/thinking-block';

it('coalesces reads and discards late results after switching back to the same session', async () => {
  let active='a';
  const pending: Array<{signal:AbortSignal,resolve:(value:string)=>void}> = [];
  const load=sessionResource(()=>active,(_,signal)=>new Promise<string>(resolve=>pending.push({signal,resolve})));
  const show=vi.fn();
  load.get(show);
  load.get(show);
  expect(pending).toHaveLength(1);
  active='b'; load.get(show);
  active='a'; load.get(show);
  expect(pending.map(x=>x.signal.aborted)).toEqual([true,true,false]);
  pending[2].resolve('current');
  pending[0].resolve('stale');
  pending[1].resolve('foreign');
  await Promise.resolve();
  expect(show.mock.calls).toEqual([['current']]);
  expect(load.peek()).toBe('current');
});

it('retries after a failed shared read',async()=>{
  const read=vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(4);
  const load=sessionResource(()=> 'test', read);
  const error=vi.fn();
  load.get(undefined,error);load.get(undefined,error);
  await new Promise(resolve=>setTimeout(resolve,0));
  expect(error).toHaveBeenCalledTimes(2);
  load.get();
  await Promise.resolve();
  expect(load.peek()).toBe(4);
});

it('bounds streaming preview work while keeping the last meaningful line',()=>{
  expect(latestThinkingLine('x'.repeat(100_000)+'\n## latest\n---\n')).toBe('latest');
});
