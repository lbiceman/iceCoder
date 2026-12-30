import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isLocalWorkbenchRequest, readWorkspaceImage, readWorkspaceText } from '../../src/web/workspace-access.js';

describe('local file and terminal access', () => {
  const request = (headers: Record<string, string> = {}, remoteAddress = '127.0.0.1') => ({
    socket: { remoteAddress },
    headers: { host: '127.0.0.1:7777', origin: 'http://127.0.0.1:7777', ...headers },
  }) as IncomingMessage;

  it('accepts the local browser, including IPv6 loopback', () => {
    expect(isLocalWorkbenchRequest(request({ 'sec-fetch-site': 'same-origin' }))).toBe(true);
    expect(isLocalWorkbenchRequest(request({ host: '[::1]', origin: 'http://[::1]' }, '::1'))).toBe(true);
    expect(isLocalWorkbenchRequest(request({ host: 'localhost', origin: 'http://localhost' }, '::ffff:127.0.0.1'))).toBe(true);
  });

  it('rejects other local apps, remote clients and forwarded requests', () => {
    for (const headers of [
      { origin: 'http://127.0.0.1:5173' }, { origin: 'null' }, { origin: '' },
      { origin: 'http://example.com', host: 'example.com' }, { 'sec-fetch-site': 'cross-site' },
      { 'x-forwarded-for': '127.0.0.1' }, { forwarded: 'for=127.0.0.1' }, { 'x-real-ip': '::1' },
    ]) expect(isLocalWorkbenchRequest(request(headers))).toBe(false);
    expect(isLocalWorkbenchRequest(request({}, '192.168.1.4'))).toBe(false);
  });
});

describe('readWorkspaceText', () => {
  let temp: string;
  let root: string;
  beforeEach(async () => {
    temp = await mkdtemp(path.join(tmpdir(), 'ice-workspace-text-'));
    root = path.join(temp, 'project');
    await mkdir(root);
  });
  afterEach(() => rm(temp, { recursive: true, force: true }));

  it('returns original image bytes and rejects active content, oversized files and outside links', async () => {
    const buffer = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
    await writeFile(path.join(root, '示例.PNG'), buffer);
    expect(await readWorkspaceImage(root, '示例.PNG')).toEqual({buffer, mime:'image/png'});
    await writeFile(path.join(root,'fake.png'), '<svg onload="alert()"/>');
    await expect(readWorkspaceImage(root, 'fake.png')).rejects.toThrow(/格式/);
    await writeFile(path.join(root,'large.jpg'), Buffer.alloc(20 * 1024 * 1024 + 1));
    await expect(readWorkspaceImage(root, 'large.jpg')).rejects.toThrow(/20 MB/);
    await mkdir(path.join(temp,'outside'));
    await writeFile(path.join(temp,'outside','photo.png'), buffer);
    await symlink(path.join(temp,'outside'), path.join(root,'link'),'junction');
    await expect(readWorkspaceImage(root, 'link/photo.png')).rejects.toThrow(/工作区/);
  });

  it('reads UTF-8 without modifying it, including empty files', async () => {
    const text = '你好\r\n<main>内容</main>';
    await writeFile(path.join(root, '中文.html'), text);
    expect(await readWorkspaceText(root, '中文.html')).toEqual({ text, bytes: Buffer.byteLength(text), truncated: false });
    await writeFile(path.join(root, 'empty'), '');
    expect((await readWorkspaceText(root, 'empty')).text).toBe('');
  });

  it('does not follow a directory link out of the workspace or accept non-files', async () => {
    await mkdir(path.join(temp, 'outside'));
    await writeFile(path.join(temp, 'outside', 'secret'), 'outside');
    await symlink(path.join(temp, 'outside'), path.join(root, 'link'), 'junction');
    for (const file of ['.', '../outside/secret', '..\\outside\\secret', 'link/secret', 'file:stream', root, 'a\0b']) {
      await expect(readWorkspaceText(root, file)).rejects.toThrow();
    }
  });

  it('rejects binary and malformed encodings', async () => {
    await writeFile(path.join(root, 'bin'), Buffer.from([42, 0]));
    await writeFile(path.join(root, 'bad'), Buffer.from([0xff]));
    await expect(readWorkspaceText(root, 'bin')).rejects.toThrow(/二进制/);
    await expect(readWorkspaceText(root, 'bad')).rejects.toThrow(/UTF-8/);
  });

  it('truncates at 512 KiB without leaving a broken multi-byte character', async () => {
    const prefix = 'x'.repeat(512 * 1024 - 1);
    await writeFile(path.join(root, 'big.txt'), prefix + '大');
    const result = await readWorkspaceText(root, 'big.txt');
    expect(result.truncated).toBe(true);
    expect(result.text).toBe(prefix);
  });
});
