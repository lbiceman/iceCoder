import { describe, expect, it } from 'vitest';
import { dedupeConflictingMemories, expandRelatedMemories, filterByContextRelevance, invalidateRescueCache } from '../../../src/memory/file-memory/memory-recall.js';
import type { LLMAdapterInterface } from '../../../src/llm/types.js';
import {
  filterMemoriesByWorkspace,
  inferMemoryProjectKeys,
  inferWorkspaceProjectKeys,
} from '../../../src/memory/file-memory/memory-workspace-filter.js';
import type { MemoryHeader } from '../../../src/memory/file-memory/types.js';

function mem(partial: Partial<MemoryHeader> & Pick<MemoryHeader, 'filename'>): MemoryHeader {
  return {
    filePath: `/tmp/${partial.filename}`,
    mtimeMs: 1,
    name: partial.filename,
    description: '',
    type: 'project',
    level: 'project_fact',
    evidenceStrength: 'explicit',
    confidence: 0.9,
    recallCount: 1,
    lastRecalledMs: 0,
    createdMs: 0,
    tags: [],
    source: undefined,
    contentPreview: '',
    eventDateMs: 0,
    ...partial,
  };
}

describe('recall isolation', () => {
  it('does not use project or language scope alone to infer a connection between facts', () => {
    const tags = ['project:cloud','lang:go'];
    const a = mem({filename:'cache.md', tags:[...tags, 'redis']});
    const b = mem({filename:'auth.md', tags:[...tags, 'login']});
    const c = mem({filename:'storage.md', tags:[...tags,'redis','backup']});
    expect(expandRelatedMemories([a], [a,b,c], new Set())).toEqual([c]);
  });

  it('keeps the decision tied to the actual query, ordered documents and revision', async () => {
    invalidateRescueCache();
    const rows = ['one.md', 'two.md'].map(filename => mem({ filename }));
    let calls = 0;
    const model = { chat: async ([, user]: {content: string}[]) => {
      calls++;
      const prompt = user.content;
      const first = prompt.indexOf('[one.md]') < prompt.indexOf('[two.md]');
      return { content: JSON.stringify({ relevant: [prompt.includes('cinder') === first ? 1 : 2] }) };
    } } as unknown as LLMAdapterInterface;
    const recall = (content: string, docs = rows) =>
      filterByContextRelevance(docs, [{ role: 'user', content }], model, { enabled: true });
    expect(await recall('cinder')).toEqual([rows[0]]);
    expect(await recall('cinder')).toEqual([rows[0]]);
    expect(calls).toBe(1);
    expect(await recall('cinder', [...rows].reverse())).toEqual([rows[0]]);
    expect(await recall('azure')).toEqual([rows[1]]);
    rows[1].mtimeMs++;
    expect(await recall('azure')).toEqual([rows[1]]);
    expect(calls).toBe(4);
  });

  it('does not inject unrelated memories on filter failure or cache transient failures', async () => {
    const row = mem({ filename: 'unrelated.md' });
    let calls = 0;
    const model = { chat: async () => ({ content: ++calls === 1 ? 'invalid' : '{"relevant":[1]}' }) } as unknown as LLMAdapterInterface;
    const run = () => filterByContextRelevance([row], [{role:'user', content:'cinder'}], model, {enabled:true});
    expect(await run()).toEqual([]);
    expect(await run()).toEqual([row]);
  });

  it('distinguishes explicit project names, including Unicode and generic tool filenames', () => {
    const rows = ['web', 'webapp', '中文项目', '中文', '新项目'].map(project =>
      mem({ filename: 'git-' + project + '.md', tags: ['project:' + project] }));
    for (const [i, name] of ['web', 'webapp', '中文项目', '中文', '新项目'].entries()) {
      expect(filterMemoriesByWorkspace(rows, '/repos/' + name)).toEqual([rows[i]]);
    }
  });

  it('does not collapse independent facts tagged with a language, and respects explicit corrections', () => {
    const unrelated = ['a', 'b'].map(filename => mem({filename, tags:['lang:go']}));
    const old = mem({ filename: 'old', tags: ['pref:tests'] });
    const newer = mem({ filename: 'new', tags: ['pref:tests'], mtimeMs: 99, confidence: 0.8 });
    expect(dedupeConflictingMemories([...unrelated, old, newer])).toEqual([...unrelated, newer]);
  });
});

describe('memory-workspace-filter', () => {
  it('从 iceCoder 路径识别项目键', () => {
    const keys = inferWorkspaceProjectKeys('D:/work/self/iceCoder');
    expect(keys).toContain('icecoder');
  });

  it('unity 文件名抽出 unity 键，git 文件名为通用记忆', () => {
    expect(inferMemoryProjectKeys(mem({
      filename: 'unity-preprocessor-guard-compilation.md',
      tags: ['lang:csharp', 'platform:unity'],
      type: 'feedback',
    }))).toContain('unity');
    expect(inferMemoryProjectKeys(mem({
      filename: 'git-not-in-path-full-path.md',
      tags: ['dimension:git'],
      type: 'feedback',
    }))).toEqual([]);
  });

  it('iceCoder 工作区丢掉其它项目 overview，保留用户偏好和通用排错', () => {
    const pool = [
      mem({ filename: 'icecoder-owner-context.md', tags: ['project:icecoder'], type: 'project' }),
      mem({ filename: 'climbingStairs-overview.md', tags: ['game:2d-climbing'], type: 'project' }),
      mem({ filename: 'unity-manage-build-output-path-gotcha.md', tags: ['platform:unity'], type: 'feedback' }),
      mem({ filename: 'git-not-in-path-full-path.md', tags: ['dimension:git'], type: 'feedback' }),
      mem({ filename: 'user-pwsh7-preferred-shell.md', tags: [], type: 'user' }),
    ];
    const kept = filterMemoriesByWorkspace(pool, 'D:/work/self/iceCoder').map(m => m.filename);
    expect(kept).toContain('icecoder-owner-context.md');
    expect(kept).toContain('git-not-in-path-full-path.md');
    expect(kept).toContain('user-pwsh7-preferred-shell.md');
    expect(kept).not.toContain('climbingStairs-overview.md');
    expect(kept).not.toContain('unity-manage-build-output-path-gotcha.md');
  });
});
