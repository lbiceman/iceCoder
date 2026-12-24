import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { within } from '../tools/sandbox/policy.js';

/** Local workbench privileges are not shared with embedded previews, LAN or tunnel clients. */
export function isLocalWorkbenchRequest(req: IncomingMessage): boolean {
  const peer = req.socket.remoteAddress;
  if (!peer || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return false;
  const headers = req.headers;
  if (Object.keys(headers).some(h => /^(?:forwarded$|x-forwarded-|cf-connecting-ip|x-real-ip)/.test(h))) return false;
  if (!headers.origin || !headers.host) return false;
  try {
    const origin = new URL(headers.origin);
    return (origin.protocol === 'http:' || origin.protocol === 'https:')
      && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
      && origin.host === headers.host && origin.origin === headers.origin
      && (!headers['sec-fetch-site'] || headers['sec-fetch-site'] === 'same-origin');
  } catch { return false; }
}

const maxBytes = 512 * 1024;

export function assertWorkspacePath(file: string) {
  if (typeof file !== 'string' || !file || file.includes('\0') || file.length > 4096
    || path.isAbsolute(file) || file.includes(':') || file.split(/[\\/]/).includes('..')) {
    throw Error('请选择工作区内的相对路径。');
  }
}

export async function readWorkspaceText(root: string, file: string) {
  assertWorkspacePath(file);
  const base = await realpath(root);
  const target = await realpath(path.resolve(base, file));
  if (!within(base, target)) throw Error('无法查看工作区之外的文件。');
  const expected = await stat(target);
  if (!expected.isFile()) throw Error('只能打开普通文件。');
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino
      || !within(base, await realpath(target))) throw Error('文件已变化，请重新打开。');
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.min(info.size, maxBytes)), 0, Math.min(info.size, maxBytes), 0);
    const bytes = buffer.subarray(0, bytesRead);
    const truncated = info.size > bytesRead;
    if (bytes.includes(0)) throw Error('暂不支持预览二进制文件。');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated }); }
    catch { throw Error('仅支持 UTF-8 文本文件。'); }
    return { text, bytes: info.size, truncated };
  } finally {
    await handle.close();
  }
}
