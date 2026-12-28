import { expect, it } from 'vitest';
import type { MemoryHeader } from '../../src/memory/file-memory/types.js';
import { filterMemoriesForExecutionIntent } from '../../src/harness/memory-recall-view.js';
import { buildCoNMemoryPrompt, parseMemoryPrompt } from '../../src/harness/memory-prompt-budget.js';
import { projectMemory } from '../../src/harness/request-memory.js';
import { independentObservation, revisionTargets } from '../../src/harness/memory-learning.js';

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
    expect(independentObservation('root',id,'我用 Mercurial 管理版本。')).toBe(id === 'two');
  }
  const auto={name:'开发环境',description:'开发环境用 Linux',type:'user',source:'llm_extract',level:'preference'} as MemoryHeader;
  const rows=[auto,{...auto,source:'user'}];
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
