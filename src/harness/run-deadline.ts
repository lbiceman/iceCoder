import type { ChatFunction, StreamFunction } from './types.js';

function combine(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  return !a ? b : !b || a === b ? a : AbortSignal.any([a, b]);
}

// Only race model requests and approval waits. Workspace writes must finish or cooperatively cancel.
async function request<T>(signal: AbortSignal | undefined, invoke: () => Promise<T>): Promise<T> {
  if (!signal) return invoke();
  signal.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try {
    return await Promise.race([invoke(), aborted]);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** A late approval must never resume execution in a run that already stopped. */
export async function awaitApproval(signal: AbortSignal | undefined, ask: () => Promise<boolean>): Promise<boolean> {
  try {
    const approved = await request(signal, ask);
    return approved && !signal?.aborted;
  } catch (error) {
    if (signal?.aborted) return false;
    throw error;
  }
}

export function bindRunRequests(run: AbortSignal | undefined, chat: ChatFunction, stream?: StreamFunction): {
  chat: ChatFunction;
  stream?: StreamFunction;
} {
  return {
    chat: (messages, options) => {
      const signal = combine(run, options.signal ?? undefined);
      return request(signal, () => chat(messages, { ...options, signal }));
    },
    stream: stream && (async (messages, callback, options) => {
      const signal = combine(run, options.signal ?? undefined);
      let active = true;
      try {
        return await request(signal, () => stream(messages, (chunk, done) => {
          if (active && !signal?.aborted) callback(chunk, done);
        }, { ...options, signal }));
      } finally {
        active = false;
      }
    }),
  };
}
