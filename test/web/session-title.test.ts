/**
 * 会话标题：首条提示词截取与占位回填
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('session-title', () => {
  let tempDir: string;
  const prevSessionsDir = process.env.ICE_SESSIONS_DIR;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-title-'));
    process.env.ICE_SESSIONS_DIR = tempDir;
    vi.resetModules();
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    if (prevSessionsDir === undefined) {
      delete process.env.ICE_SESSIONS_DIR;
    } else {
      process.env.ICE_SESSIONS_DIR = prevSessionsDir;
    }
  });

  it('deriveSessionTitleFromPrompt truncates long text', async () => {
    const { deriveSessionTitleFromPrompt, SESSION_TITLE_MAX_LEN } = await import(
      '../../src/web/session-title.js'
    );
    const long = '使用git diff分析刚才的变动并给出建议'.repeat(4);
    const title = deriveSessionTitleFromPrompt(long);
    expect(title.length).toBe(SESSION_TITLE_MAX_LEN);
    expect(title.endsWith('…')).toBe(true);
    expect(title.startsWith('使用git diff')).toBe(true);
    expect(deriveSessionTitleFromPrompt('短标题')).toBe('短标题');
    expect(deriveSessionTitleFromPrompt('检查输出\n\n【引用内容】\n终端输出\n> private')).toBe('检查输出');
    expect(deriveSessionTitleFromPrompt('Check\n\n[References]\nfile.ts\n> code')).toBe('Check');
  });

  it('New chat 也是占位标题', async () => {
    const { isPlaceholderSessionTitle } = await import('../../src/web/session-title.js');
    expect(isPlaceholderSessionTitle('New chat')).toBe(true);
    expect(isPlaceholderSessionTitle('新会话')).toBe(true);
    expect(isPlaceholderSessionTitle('我的专项')).toBe(false);
  });

  it('applyFirstPromptSessionTitle updates placeholder on first user message', async () => {
    const sessionId = 'abc12345';
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'index.json'),
      JSON.stringify([
        {
          id: sessionId,
          title: '新会话',
          createdAt: 1,
          updatedAt: 1,
          messageCount: 0,
        },
      ]),
      'utf-8',
    );
    await fs.writeFile(
      path.join(tempDir, `${sessionId}.json`),
      JSON.stringify([{ role: 'user', content: '帮我写单元测试', id: 'u1' }]),
      'utf-8',
    );

    const { applyFirstPromptSessionTitle } = await import('../../src/web/session-title.js');
    const title = await applyFirstPromptSessionTitle(sessionId, '帮我写单元测试');
    expect(title).toBe('帮我写单元测试');

    const index = JSON.parse(await fs.readFile(path.join(tempDir, 'index.json'), 'utf-8')) as {
      title: string;
    }[];
    expect(index[0].title).toBe('帮我写单元测试');
  });

  it('New chat 在先发图片、再发文字时用第一条文字做标题', async () => {
    const sessionId = 'imgthen';
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'index.json'),
      JSON.stringify([
        {
          id: sessionId,
          title: 'New chat',
          createdAt: 1,
          updatedAt: 1,
          messageCount: 0,
        },
      ]),
      'utf-8',
    );
    const sessionFile = path.join(tempDir, `${sessionId}.json`);
    await fs.writeFile(
      sessionFile,
      JSON.stringify([
        { role: 'user', content: '', images: ['/api/sessions/imgthen/images/a.png'], id: 'u0' },
      ]),
      'utf-8',
    );

    const { applyFirstPromptSessionTitle } = await import('../../src/web/session-title.js');
    expect(await applyFirstPromptSessionTitle(sessionId, '')).toBeNull();

    await fs.writeFile(
      sessionFile,
      JSON.stringify([
        { role: 'user', content: '', images: ['/api/sessions/imgthen/images/a.png'], id: 'u0' },
        { role: 'user', content: '看一下标题栏被蒙版盖住的问题', id: 'u1' },
      ]),
      'utf-8',
    );
    const title = await applyFirstPromptSessionTitle(sessionId, '看一下标题栏被蒙版盖住的问题');
    expect(title).toBe('看一下标题栏被蒙版盖住的问题');
  });

  it('占位标题仍在时，后一条文字不会盖过第一条文字', async () => {
    const sessionId = 'firstwins';
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'index.json'),
      JSON.stringify([
        {
          id: sessionId,
          title: 'New chat',
          createdAt: 1,
          updatedAt: 1,
          messageCount: 0,
        },
      ]),
      'utf-8',
    );
    await fs.writeFile(
      path.join(tempDir, `${sessionId}.json`),
      JSON.stringify([
        { role: 'user', content: '第一条文字需求', id: 'u1' },
        { role: 'user', content: '第二条不要当标题', id: 'u2' },
      ]),
      'utf-8',
    );

    const { applyFirstPromptSessionTitle } = await import('../../src/web/session-title.js');
    const title = await applyFirstPromptSessionTitle(sessionId, '第二条不要当标题');
    expect(title).toBe('第一条文字需求');
  });

  it('applyFirstPromptSessionTitle skips when user renamed', async () => {
    const sessionId = 'xyz99999';
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'index.json'),
      JSON.stringify([
        {
          id: sessionId,
          title: '我的专项',
          createdAt: 1,
          updatedAt: 1,
          messageCount: 0,
        },
      ]),
      'utf-8',
    );
    await fs.writeFile(
      path.join(tempDir, `${sessionId}.json`),
      JSON.stringify([{ role: 'user', content: 'hello', id: 'u1' }]),
      'utf-8',
    );

    const { applyFirstPromptSessionTitle } = await import('../../src/web/session-title.js');
    const title = await applyFirstPromptSessionTitle(sessionId, 'hello');
    expect(title).toBeNull();
  });

  it('backfillPlaceholderSessionTitles fills from persisted messages', async () => {
    const sessionId = 'default';
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'index.json'),
      JSON.stringify([
        {
          id: sessionId,
          title: '默认会话',
          createdAt: 1,
          updatedAt: 1,
          messageCount: 0,
        },
      ]),
      'utf-8',
    );
    await fs.writeFile(
      path.join(tempDir, `${sessionId}.json`),
      JSON.stringify([{ role: 'user', content: '审计多会话实现' }]),
      'utf-8',
    );

    const { backfillPlaceholderSessionTitles } = await import('../../src/web/session-title.js');
    const index = await backfillPlaceholderSessionTitles([
      {
        id: sessionId,
        title: '默认会话',
        createdAt: 1,
        updatedAt: 1,
        messageCount: 0,
      },
    ]);
    expect(index[0].title).toBe('审计多会话实现');
  });

  it('updates message count and replaces an auto title derived from a deleted prompt', async () => {
    const sessionId = 'delete-title';
    await fs.writeFile(
      path.join(tempDir, 'index.json'),
      JSON.stringify([{
        id: sessionId,
        title: '第一条需求',
        createdAt: 1,
        updatedAt: 1,
        messageCount: 2,
      }]),
      'utf-8',
    );

    const { updateSessionMetadataAfterMessageDelete } = await import(
      '../../src/web/session-title.js'
    );
    const title = await updateSessionMetadataAfterMessageDelete(sessionId, {
      deletedPrompt: '第一条需求',
      firstRemainingPrompt: '第二条需求',
      remainingUserCount: 1,
    });

    expect(title).toBe('第二条需求');
    const index = JSON.parse(await fs.readFile(path.join(tempDir, 'index.json'), 'utf-8')) as {
      title: string;
      messageCount: number;
    }[];
    expect(index[0]).toMatchObject({ title: '第二条需求', messageCount: 1 });
  });

  it('preserves a custom title while updating the message count', async () => {
    const sessionId = 'custom-title';
    await fs.writeFile(
      path.join(tempDir, 'index.json'),
      JSON.stringify([{
        id: sessionId,
        title: '我的专项',
        createdAt: 1,
        updatedAt: 1,
        messageCount: 2,
      }]),
      'utf-8',
    );

    const { updateSessionMetadataAfterMessageDelete } = await import(
      '../../src/web/session-title.js'
    );
    const title = await updateSessionMetadataAfterMessageDelete(sessionId, {
      deletedPrompt: '第一条需求',
      firstRemainingPrompt: '第二条需求',
      remainingUserCount: 1,
    });

    expect(title).toBeNull();
    const index = JSON.parse(await fs.readFile(path.join(tempDir, 'index.json'), 'utf-8')) as {
      title: string;
      messageCount: number;
    }[];
    expect(index[0]).toMatchObject({ title: '我的专项', messageCount: 1 });
  });
});
