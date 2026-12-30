import { expect, it } from 'vitest';
import { mkdtemp, rm, writeFile, unlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { scanMemoryFiles } from '../../src/memory/file-memory/memory-scanner.js';
import { recordMemoryRecall } from '../../src/memory/file-memory/memory-revision.js';
import type { MemoryHeader } from '../../src/memory/file-memory/types.js';
import { filterMemoriesForExecutionIntent } from '../../src/harness/memory-recall-view.js';
import { buildCoNMemoryPrompt, parseMemoryPrompt } from '../../src/harness/memory-prompt-budget.js';
import { projectMemory } from '../../src/harness/request-memory.js';
import { independentObservation, revisionTargets } from '../../src/harness/memory-learning.js';

it('drops stale excerpts and cached facts after edits or deletion but accepts recall-only updates', async () => {
  const root = await mkdtemp(path.join(tmpdir(),'memory-projection-'));
  try {
    const file = path.join(root,'rule.md');
    const raw = '---\ntype: feedback\nlevel: hard_rule\nevidenceStrength: explicit\n---\n使用蓝绿部署';
    await writeFile(file, raw);
    const rows = await scanMemoryFiles(root);
    const lookup = async (content?:string) => (await projectMemory('部署配置',
      content ? [{role:'user',content}] : [], rows, 32000)).prompt;
    const snapshot = await lookup();
    expect(snapshot).toContain('蓝绿部署');
    const updated = recordMemoryRecall(raw, rows[0].mtimeMs, 1, new Date().toISOString());
    await writeFile(file, updated);
    await utimes(file, 100, 100);
    expect(await lookup(snapshot)).toContain('蓝绿部署');
    expect(await lookup()).toContain('蓝绿部署');
    await writeFile(file, updated.replace('蓝绿','灰度'));
    await utimes(file, 200, 200);
    expect(await lookup(snapshot)).toBe('');
    expect(await lookup()).toBe('');
    await unlink(file);
    expect(await lookup(snapshot)).toBe('');
    expect(await lookup()).toBe('');
  } finally {
    await rm(root, {recursive:true, force:true});
  }
});

it('keeps topical workspace facts out of unrelated turns and preserves relevant synonyms',async()=>{
  const row = {level:'project_fact',type:'project',evidenceStrength:'explicit',mtimeMs:Date.now(),confidence:1,
    tags:[], name:'上线流程',description:'上线前准备',contentPreview:'上线时使用蓝绿切换',
    filename:'ws-11112222333344445555--blue.md'} as unknown as MemoryHeader;
  const lookup = async (query:string) => (await projectMemory(query,[],[row],65536)).prompt;
  expect(await lookup('请解释关系数据库')).toBe('');
  const style = {...row, name:'简报格式', contentPreview:'每条摘要限制一句话'};
  const coarse = buildCoNMemoryPrompt([{filename:style.filename,mtimeMs:style.mtimeMs,content:style.contentPreview,
    description:'',type:'project',age:'today',freshness:'fresh',confidence:1,recallCount:0}], 'keyword pre-LLM recall');
  expect((await projectMemory('给一句新年寄语',[{role:'user',content:coarse}],[style],65536)).prompt).toBe('');
  expect(await lookup('怎么部署？')).toContain('蓝绿切换');
  row.level = 'hard_rule';
  expect(await lookup('请解释关系数据库')).toContain('蓝绿切换');
});

it('requires independent durable statements and a matched auto-written topic for revisions',()=>{
  for(const id of ['one','two']){
    expect(independentObservation('root',id,'我用什么命令查看版本？')).toBe(false);
    expect(independentObservation('root',id,'我用这种格式可以吗')).toBe(false);
    expect(independentObservation('root',id,'我们用这种工具好不好')).toBe(false);
    expect(independentObservation('root',id,'我用 Mercurial 管理版本。')).toBe(id === 'two');
  }
  const auto={name:'开发环境',description:'开发环境用 Linux',type:'user',source:'llm_extract',level:'preference'} as MemoryHeader;
  const rows=[auto,{...auto,source:'user'},{...auto,expiresAtMs:Date.now()-1}];
  expect(revisionTargets('我现在喜欢用 BSD 做开发环境',rows)).toEqual([auto]);
  expect(revisionTargets('我现在喜欢用这种排版',rows)).toEqual([]);
  expect(revisionTargets('我喜欢用 BSD 做开发环境，不要保存到记忆',rows)).toEqual([]);
});

it('does not re-inject weak observations when no relevant context was found',()=>{
  const observation={type:'feedback',level:'observation',filename:'other.md',tags:[],
    description:'weekend cycling',contentPreview:'check tyres'} as unknown as MemoryHeader;
  const rule={...observation,level:'hard_rule',evidenceStrength:'explicit'} as MemoryHeader;
  const query='implement a file parser';
  expect(filterMemoriesForExecutionIntent(query,[observation])).toEqual([]);
  expect(filterMemoriesForExecutionIntent(query,[observation,rule])).toEqual([rule]);
});

it('prioritizes explicit rules and rechecks expiry at projection without edits',async()=>{
  const source = {type:'feedback',description:'',age:'today',freshness:'fresh' as const,
    confidence:1,recallCount:0,mtimeMs:Date.now()};
  const items = ['note','expired','rule'].map(name => ({...source,filename:name+'.md',fact:name}));
  const content = buildCoNMemoryPrompt(items,'keyword');
  const rows = items.map(item => ({...item,level:item.fact === 'note' ? 'observation' : 'hard_rule',
    evidenceStrength:'explicit',expiresAtMs:item.fact === 'expired' ? Date.now()-1 : undefined})) as unknown as MemoryHeader[];
  const result = await projectMemory('test',[{role:'user',content}],rows,32000);
  expect(parseMemoryPrompt(result.prompt)?.items.map(item => item.fact)).toEqual(['rule','note']);
  expect(result.prompt).not.toContain('recallCount');
  expect(result.prompt.length).toBeLessThan(buildCoNMemoryPrompt([items[2],items[0]],'keyword').length);
});

it('rechecks source revisions before injecting an already rendered memory',async()=>{
  const source={type:'feedback',description:'',age:'today',freshness:'fresh' as const,confidence:0.9,
    recallCount:0,mtimeMs:10};
  const content=buildCoNMemoryPrompt([
    {...source,filename:'retired.md',fact:'retired guidance'},
    {...source,filename:'updated.md',fact:'prior guidance'},
    {...source,filename:'active.md',fact:'active guidance'},
  ],'keyword');
  const rows=[{filename:'updated.md',mtimeMs:11},{filename:'active.md',mtimeMs:10}] as MemoryHeader[];
  const result=await projectMemory('test',[{role:'user',content}],rows,128000);
  expect(parseMemoryPrompt(result.prompt)?.items.map(item=>item.fact)).toEqual(['active guidance']);
});
