import { setTimeout as delay } from 'node:timers/promises';
import { GitWorkspaceError } from './git-review-errors.js';

export const githubResponseLimit = 4 * 1024 * 1024;

function waitForRetry(response: Response) {
  if (![408,429,502,503,504].includes(response.status)) return;
  const header = response.headers.get('retry-after');
  if (!header) return response.status === 429 ? undefined : 200;
  const ms = /^\d+$/.test(header) ? Number(header)*1000 : Date.parse(header)-Date.now();
  // Surface long rate limits to the caller instead of retrying too early.
  if (Number.isFinite(ms) && ms <= 1500) return Math.max(100,ms);
}

async function readResponse(response: Response) {
  if (!response.body) throw new GitWorkspaceError('github_response');
  const reader=response.body.getReader();
  const parts:Uint8Array[]=[];
  let bytes=0;
  try {
    for (;;) {
      const next=await reader.read();
      if (next.done) break;
      bytes+=next.value.length;
      if (bytes>githubResponseLimit) throw new GitWorkspaceError('github_limit');
      parts.push(next.value);
    }
  } finally { await reader.cancel().catch(()=>{}); }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown; }
  catch { throw new GitWorkspaceError('github_response'); }
}

/** One shared deadline for headers, body and the single optional read retry.
 * Ambiguous POST results are reconciled by createDraft, never reissued here. */
export async function githubJson(endpoint:string, token:string, body?:Record<string,unknown>, signal?:AbortSignal) {
  const timeout=AbortSignal.timeout(16000);
  const abort=signal ? AbortSignal.any([signal,timeout]) : timeout;
  for (let attempt=0; ; attempt++) {
    abort.throwIfAborted();
    let wait: number | undefined;
    try {
      const response=await fetch('https://api.github.com'+endpoint,{
        method:body?'POST':'GET',redirect:'error',signal:abort,
        headers:{Authorization:'Bearer '+token,Accept:'application/vnd.github+json','Content-Type':'application/json'},
        body:body?JSON.stringify(body):undefined,
      });
      if (response.ok) return await readResponse(response);
      await response.body?.cancel().catch(()=>{});
      wait=waitForRetry(response);
      if (body || attempt || wait===undefined) throw new GitWorkspaceError('github_http',{status:response.status});
    } catch (err) {
      abort.throwIfAborted();
      const code=(err as {cause?:{code?:string}})?.cause?.code;
      if (body || attempt || !code || !['ECONNRESET','EPIPE','ETIMEDOUT','EAI_AGAIN','UND_ERR_SOCKET'].includes(code)) throw err;
      wait=200;
    }
    await delay(wait,undefined,{signal:abort});
  }
}
