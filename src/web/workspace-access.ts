import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { within } from '../tools/sandbox/policy.js';

/** Local workbench privileges are not shared with embedded previews, LAN or tunnel clients. */
export function isDirectLoopback(req: IncomingMessage): boolean {
  const peer = req.socket.remoteAddress;
  if (!peer || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) return false;
  return !Object.keys(req.headers).some(h => /^(?:forwarded$|x-forwarded-|cf-connecting-ip|x-real-ip)/.test(h));
}

export function isLocalWorkbenchRequest(req: IncomingMessage): boolean {
  if (!isDirectLoopback(req)) return false;
  const headers = req.headers;
  if (!headers.origin || !headers.host) return false;
  try {
    const origin = new URL(headers.origin);
    return (origin.protocol === 'http:' || origin.protocol === 'https:')
      && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)
      && origin.host === headers.host && origin.origin === headers.origin
      && (!headers['sec-fetch-site'] || headers['sec-fetch-site'] === 'same-origin');
  } catch { return false; }
}

export function assertWorkspacePath(file: string) {
  if (typeof file !== 'string' || !file || file.includes('\0') || file.length > 4096
    || path.isAbsolute(file) || file.includes(':') || file.split(/[\\/]/).includes('..')) {
    throw Error('请选择工作区内的相对路径。');
  }
}

async function readWorkspaceFile(root: string, file: string, limit: number, allowPartial: boolean) {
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
    if (!allowPartial && info.size > limit) throw Error('图片超过 20 MB，无法预览。');
    const buffer = Buffer.alloc(Math.min(info.size, limit));
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { buffer:buffer.subarray(0, offset), size:info.size, truncated:info.size > offset };
  } finally {
    await handle.close();
  }
}

export async function readWorkspaceText(root: string, file: string) {
  const { buffer, size, truncated } = await readWorkspaceFile(root, file, 512 * 1024, true);
  if (buffer.includes(0)) throw Error('暂不支持预览二进制文件。');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer, { stream: truncated }); }
  catch { throw Error('仅支持 UTF-8 文本文件。'); }
  return { text, bytes: size, truncated };
}

// Keep SVG in the source viewer. Only serve raster images, never active content.
export async function readWorkspaceImage(root: string, file: string) {
  assertWorkspacePath(file);
  const ext = path.extname(file).toLowerCase();
  if (!/^\.(png|jpe?g|gif|webp|bmp|ico|avif)$/.test(ext)) throw Error('不支持的图片格式。');
  const { buffer, truncated } = await readWorkspaceFile(root, file, 20 * 1024 * 1024, false);
  if (truncated) throw Error('文件已变化，请重新打开。');
  const head = buffer.toString('latin1', 0, 16);
  const mime = head.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png'
    : head.startsWith('\xff\xd8\xff') ? 'image/jpeg'
    : /^GIF8[79]a/.test(head) ? 'image/gif'
    : head.startsWith('RIFF') && head.slice(8,12) === 'WEBP' ? 'image/webp'
    : head.startsWith('BM') ? 'image/bmp'
    : head.startsWith('\0\0\x01\0') ? 'image/x-icon'
    : /^ftypavi[fs]/.test(head.slice(4)) ? 'image/avif' : '';
  if (!mime) throw Error('图片格式无效。');
  return { buffer, mime };
}
