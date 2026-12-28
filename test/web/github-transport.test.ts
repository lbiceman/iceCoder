import { afterEach, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { githubApi } from '../../src/tools/builtin/github-delivery.js';
import { githubResponseLimit } from '../../src/tools/builtin/github-transport.js';

let server:Server|undefined;
afterEach(async()=>{
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  if(server) {
    server.closeAllConnections();
    await new Promise<void>(resolve=>server!.close(()=>resolve()));
    server=undefined;
  }
});

// Exercise the real HTTP transport against a local, credential-free endpoint.
async function localGateway() {
  vi.stubEnv('ICE_GITHUB_TOKEN','offline-test-only');
  const requests:string[]=[];
  server=createServer((req,res)=>{
    requests.push(req.method!);
    if (req.url?.endsWith('/socket') && requests.length===1) {req.socket.destroy();return;}
    if (req.url?.endsWith('/slow')) {res.writeHead(429,{'Retry-After':'60'});res.end();return;}
    if (req.url?.endsWith('/large')) {res.end(' '.repeat(githubResponseLimit+1));return;}
    if (req.url?.endsWith('/invalid')) {res.end('{"unfinished"');return;}
    if (requests.length===1) {res.writeHead(503,{'Retry-After':'0'});res.end();return;}
    res.end('{"number":12}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const address=server.address();
  if (!address || typeof address==='string') throw Error('Missing port');
  const realFetch=globalThis.fetch;
  vi.stubGlobal('fetch',(url:string,init:RequestInit)=>{
    const src=new URL(url);
    expect(src.origin).toBe('https://api.github.com');
    return realFetch('http://127.0.0.1:'+address.port+src.pathname,init);
  });
  return requests;
}

it.each(['temporary','socket'])('retries a transient %s GET once',async route=>{
  const requests=await localGateway();
  expect(await githubApi()('/repos/example/demo/'+route)).toEqual({number:12});
  expect(requests).toEqual(['GET','GET']);
});
it('never retries a draft POST, even on a retryable HTTP status',async()=>{
  const requests=await localGateway();
  await expect(githubApi()('/repos/example/demo/pulls',{draft:true})).rejects.toMatchObject({code:'github_http'});
  expect(requests).toEqual(['POST']);
});
it.each([['slow','github_http'],['invalid','github_response'],['large','github_limit']])(
  'fails closed on %s without retrying',async(route,code)=>{
    const requests=await localGateway();
    await expect(githubApi()('/repos/example/demo/'+route)).rejects.toMatchObject({code});
    expect(requests).toEqual(['GET']);
  });
it('does not issue a second request after cancellation',async()=>{
  const requests=await localGateway();
  const controller=new AbortController();
  const result=githubApi(controller.signal)('/repos/example/demo/temporary');
  await once(server!,'request');
  controller.abort();
  await expect(result).rejects.toThrow();
  expect(requests).toEqual(['GET']);
});
