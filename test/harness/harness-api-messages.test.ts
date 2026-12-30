import { describe, expect, it } from 'vitest';
import { buildMessagesForLlm, mergeEphemeralIntoView } from '../../src/harness/harness-api-messages.js';
import {
  isSubAgentSealed,
  isToolBudgetSealed,
  releaseLegacyToolBudgetSeals,
  sealSubAgentResultsForApi,
  TOOL_RESULT_BUDGET_TRUNCATION_MARKER,
  truncateOldSubAgentResult,
} from '../../src/harness/harness-message-budget.js';
import type { UnifiedMessage } from '../../src/llm/types.js';
import { formatReadFileCappedPage, formatReadFileRange } from '../../src/tools/read-file-page.js';
import { shapeToolResult } from '../../src/harness/tool-result-budget.js';

const KEEP_RECENT = 6;
const OLD_BUDGET = 3000;

it('keeps request-only context fixed while tools and volatile status advance', () => {
  const messages: UnifiedMessage[] = [
    {role:'system',content:'rules'}, {role:'user',content:'past'}, {role:'assistant',content:'done'},
    {role:'user',content:[{type:'text',text:'now'}]},
  ];
  const first = buildMessagesForLlm(messages,{sessionContext:'workspace',turnContext:'skill',blocks:['status A']});
  messages.push({role:'assistant',content:'',toolCalls:[{id:'f', name:'read_file', arguments:{path:'x'}}]},
    {role:'tool',toolCallId:'f',content:'result'});
  const next = buildMessagesForLlm(messages,{sessionContext:'workspace',turnContext:'skill',blocks:['status B']});
  expect(next.slice(0,first.length - 1)).toEqual(first.slice(0,-1));
  expect(next[3].content).toBe('skill');
  expect(next.at(-1)?.content).toBe('status B');
  expect(next[5].toolCalls?.[0].id).toBe(next[6].toolCallId);
  expect(JSON.stringify(buildMessagesForLlm(messages))).not.toMatch(/workspace|skill|status/);
});

it.each(['read_skill','search_skills','glob','grep'])('folds repeated %s results only for matching local calls',name=>{
  const content = '说明文档'.repeat(200);
  const call = (id:string, args:Record<string,unknown>, toolName=name):UnifiedMessage[]=>[
    {role:'assistant',content:'',toolCalls:[{id,name:toolName,arguments:args}]},
    {role:'tool',toolCallId:id,content,toolResultMeta:{toolName,success:true,strategy:'full',
      originalChars:content.length,injectedChars:content.length,originalTokens:800,injectedTokens:800}},
  ];
  const history = [...call('a',{query:'one'}),...call('b',{query:'one'})];
  expect(buildMessagesForLlm(history)[3].content).toContain('Same successful result');
  expect(history[3].content).toBe(content);
  expect(buildMessagesForLlm(history.slice(2))[1].content).toBe(content);
  expect(buildMessagesForLlm([...history,...call('c',{query:'two'})]).at(-1)?.content).toBe(content);
  for (const tool of ['run_command','write_file','search_mcp_tools','mcp_remote_status']) {
    expect(buildMessagesForLlm([...call('a',{},tool),...call('b',{},tool)])[3].content).toBe(content);
  }
});

it('references identical reads only when their complete original is still in this request', () => {
  const text = 'original content '.repeat(100);
  function read(id:string, content=text, path='a.ts'):UnifiedMessage[] {
    return [{role:'assistant',content:'',toolCalls:[{id,name:'read_file',arguments:{path}}]},
      {role:'tool',toolCallId:id,content,toolResultMeta:{
        toolName:'read_file',success:true,strategy:'full',path,readVersion:'v1',
        lines:{start:1,end:2,total:2},originalChars:content.length,injectedChars:content.length,
        originalTokens:420,injectedTokens:420,
      }}];
  }
  const history = [...read('one'),...read('two')];
  const wire = buildMessagesForLlm(history);
  expect(wire[1].content).toBe(text);
  expect(wire[3].content).toContain('Re-read succeeded');
  expect(wire[3].toolCallId).toBe('two');
  expect(history[3].content).toBe(text);
  expect(buildMessagesForLlm(history.slice(2))[1].content).toBe(text);
  const changed = text.replace('original','modified');
  for (const more of [read('other',text,'b.ts'),read('changed',changed),
    [{role:'user' as const,content:'check again'},...read('new')]]) {
    expect(buildMessagesForLlm([...history,...more]).at(-1)?.content).toBe(more.at(-1)?.content);
  }
  const meta = history[1].toolResultMeta!;
  meta.success = false;
  expect(buildMessagesForLlm(history)[3].content).toBe(text);
  meta.success = true;
  meta.strategy = 'page';
  expect(buildMessagesForLlm(history)[3].content).toBe(text);
});

describe('visible file ranges in the request', () => {
  const path = 'src/examples.ts';
  const lines = Array.from({ length: 140 }, (_, i) => 'row ' + i + ' 内容 '.repeat(15));
  const range = (start: number, end: number) => formatReadFileRange(path, lines, start, end);
  function read(id: string, page: ReturnType<typeof range>, version = 'v1'): UnifiedMessage[] {
    const { view, meta } = shapeToolResult({toolName:'read_file', output:page.output,
      readRange:{...page.range, readVersion:version}, budget:{cls:'file_read', source:'tier', capTokens:12000}});
    return [{role:'assistant', content:'', toolCalls:[{id,name:'read_file',arguments:{path}}]},
      {role:'tool',toolCallId:id,content:view,toolResultMeta:{...meta,success:true}}];
  }
  it('references only a fully covered, identical excerpt, retaining its header and canonical body', () => {
    const excerpt = range(8, 25);
    for (const first of [range(4,40), {output:lines.join('\n'), range:{
      ...range(1,lines.length).range, numbered:false, headerLines:0,
    }}]) {
      const history = [...read('a',first),...read('b',excerpt)];
      const wire = buildMessagesForLlm(history);
      expect(wire[3].content).toContain('lines 8-25');
      expect(wire[3].content).toContain('Re-read succeeded');
      expect(wire[3].toolCallId).toBe('b');
      expect(history[3].content).toBe(excerpt.output);
      expect(buildMessagesForLlm(history.slice(2))[1].content).toBe(excerpt.output);
    }
  });
  it('preserves the continuation instruction when a capped page is repeated', () => {
    const page = formatReadFileCappedPage(path,lines,1,lines.length,1000);
    const wire = buildMessagesForLlm([...read('a',page),...read('b',page)]);
    expect(wire[1].content).toBe(page.output);
    expect(wire[3].content).toContain('Re-read succeeded');
    expect(wire[3].content).toContain('Next: read_file offset=' + (page.range.endLine + 1));
    expect(String(wire[3].content).length).toBeLessThan(page.output.length);
  });
  it('keeps the body on partial overlap, edits, a new version, a new request or a sealed source', () => {
    const excerpt = range(8,25);
    const sealed = read('sealed', range(1,40));
    sealed[1].apiSealedContent = 'omitted';
    sealed[1].apiSealedBy = 'pressureClear';
    for (const first of [
      read('partial',range(9,40)),
      read('changed',formatReadFileRange(path, lines.map((l,i) => i === 16 ? l.replace('16','xx') : l),1,40)),
      read('older',range(1,40),'v0'),
      [...read('old',range(1,40)),{role:'user' as const,content:'Inspect it again'}], sealed,
    ]) expect(buildMessagesForLlm([...first,...read('b',excerpt)]).at(-1)?.content).toBe(excerpt.output);
  });
});

function makeAssistantToolRound(i: number, contentLen: number): UnifiedMessage[] {
  const tcId = `tc-${i}`;
  return [
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: tcId, name: 'read_file', arguments: {} }],
    },
    {
      role: 'tool',
      content: `tool-${i}:${'x'.repeat(contentLen)}`,
      toolCallId: tcId,
    },
  ];
}

function makeToolMessages(count: number, contentLen: number): UnifiedMessage[] {
  const msgs: UnifiedMessage[] = [];
  for (let i = 0; i < count; i++) {
    msgs.push({
      role: 'tool',
      content: `tool-${i}:${'x'.repeat(contentLen)}`,
      toolCallId: `tc-${i}`,
    });
  }
  return msgs;
}

describe('buildMessagesForLlm · tool results', () => {
  it('sends older long tool results in full instead of a 3000-char seal', () => {
    const canonical: UnifiedMessage[] = [
      { role: 'user', content: 'hi' },
      ...makeToolMessages(KEEP_RECENT + 4, OLD_BUDGET + 5_000),
    ];
    const fullContent = canonical[1].content as string;

    const apiView = buildMessagesForLlm(canonical, {});

    const oldest = apiView.find(m => m.role === 'tool' && m.toolCallId === 'tc-0');
    expect(oldest!.content).toBe(fullContent);
    expect(canonical[1].apiSealedContent).toBeUndefined();
  });

  it('keeps a theme section in the middle of an early file read visible', () => {
    const themes = ['dark', 'light', 'modern', 'fresh']
      .map(t => `[data-theme="${t}"] {\n${'  --token: #000;\n'.repeat(120)}}`)
      .join('\n\n');
    const canonical: UnifiedMessage[] = [
      { role: 'user', content: 'ui' },
      ...makeAssistantToolRound(0, 0).map(m => (m.role === 'tool' ? { ...m, content: themes } : m)),
      ...Array.from({ length: 10 }, (_, i) => makeAssistantToolRound(i + 1, 200)).flat(),
    ];

    const apiView = buildMessagesForLlm(canonical, {});

    const first = apiView.find(m => m.toolCallId === 'tc-0');
    expect(String(first!.content)).toContain('[data-theme="modern"]');
  });

  it('uses pressureClear seals as the API view without touching content', () => {
    const canonical: UnifiedMessage[] = [
      { role: 'user', content: 'task' },
      {
        role: 'tool',
        toolCallId: 'tc-old',
        content: 'FULL-BODY'.repeat(500),
        apiSealedContent: '[Old tool result cleared for context] tool=grep (~4500 chars removed)',
        apiSealedBy: 'pressureClear',
      },
    ];

    const apiView = buildMessagesForLlm(canonical, {});

    expect(apiView[1].content).toContain('[Old tool result cleared for context]');
    expect(canonical[1].content).toBe('FULL-BODY'.repeat(500));
  });

  it('appends ephemeral blocks at the end without mutating canonical', () => {
    const canonical: UnifiedMessage[] = [{ role: 'user', content: 'task' }];
    const beforeLen = canonical.length;

    const apiView = buildMessagesForLlm(canonical, {
      blocks: ['[System Runtime State]\nstate\n[/System Runtime State]'],
    });

    expect(canonical.length).toBe(beforeLen);
    const runtimeInView = apiView.find(m =>
      typeof m.content === 'string' && m.content.includes('[System Runtime State]'),
    );
    expect(runtimeInView).toBeDefined();
    expect(runtimeInView?.promptCacheEphemeral).toBe(true);
    expect(canonical.some(m => m.promptCacheEphemeral)).toBe(false);
  });

  it('keeps ephemeral separate from trailing canonical user for cache-friendly tail', () => {
    const canonical: UnifiedMessage[] = [
      { role: 'user', content: '<system-reminder>Recalled Memories\nstable memory</system-reminder>' },
    ];
    const apiView = buildMessagesForLlm(canonical, {
      blocks: ['[System Runtime State]\nrt\n[/System Runtime State]'],
    });

    expect(apiView).toHaveLength(2);
    expect(apiView[0].content).toBe('<system-reminder>Recalled Memories\nstable memory</system-reminder>');
    expect(String(apiView[1].content)).toContain('[System Runtime State]');
    expect(String(apiView[0].content)).not.toContain('[System Runtime State]');
  });

  it('produces identical API view for same canonical and ephemeral inputs', () => {
    const canonical: UnifiedMessage[] = [
      { role: 'user', content: 'task' },
      ...makeToolMessages(KEEP_RECENT + 2, OLD_BUDGET + 500),
    ];
    const ephemeral = { blocks: ['[Workspace Anchor]\nroot\n[/Workspace Anchor]'] };

    const a = buildMessagesForLlm(canonical, ephemeral);
    const b = buildMessagesForLlm(canonical.map(m => ({ ...m })), ephemeral);

    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it('keeps earlier tool bytes stable as canonical grows', () => {
    const ephemeral = { blocks: ['[System Runtime State]\nstatic\n[/System Runtime State]'] };
    let canonical: UnifiedMessage[] = [
      { role: 'user', content: 'task' },
      ...Array.from({ length: KEEP_RECENT + 2 }, (_, i) => makeAssistantToolRound(i, OLD_BUDGET + 500)).flat(),
    ];

    const round1 = buildMessagesForLlm(canonical, ephemeral);
    canonical = [...canonical, ...makeAssistantToolRound(KEEP_RECENT + 2, 100)];
    const round2 = buildMessagesForLlm(canonical, ephemeral);

    expect(round2.find(m => m.toolCallId === 'tc-0')!.content)
      .toBe(round1.find(m => m.toolCallId === 'tc-0')!.content);
  });

  it('merges multiple ephemeral blocks into a single trailing user message', () => {
    const view: UnifiedMessage[] = [
      { role: 'assistant', content: 'done' },
    ];
    mergeEphemeralIntoView(view, {
      blocks: [
        '[System Runtime State]\na\n[/System Runtime State]',
        '[Workspace Anchor]\nb\n[/Workspace Anchor]',
      ],
    });

    expect(view).toHaveLength(2);
    expect(view[1].role).toBe('user');
    expect(view[1].content).toContain('[System Runtime State]');
    expect(view[1].content).toContain('[Workspace Anchor]');
  });
});

describe('releaseLegacyToolBudgetSeals', () => {
  it('drops explicit and marker-only 3000-char seals from loaded history', () => {
    const shared: UnifiedMessage = {
      role: 'tool',
      toolCallId: 'a',
      content: 'A'.repeat(5_000),
      apiSealedContent: 'A'.repeat(100),
      apiSealedBy: 'toolBudget',
    };
    const msgs: UnifiedMessage[] = [
      shared,
      {
        role: 'tool',
        toolCallId: 'b',
        content: 'B'.repeat(5_000),
        apiSealedContent: `B${TOOL_RESULT_BUDGET_TRUNCATION_MARKER}原始长度 5000 字符]`,
      },
      {
        role: 'tool',
        toolCallId: 'c',
        content: '[SubAgent Result]\nfull',
        apiSealedContent: 'sealed-sub',
        apiSealedBy: 'subAgent',
      },
    ];

    expect(releaseLegacyToolBudgetSeals(msgs)).toBe(2);
    expect(msgs[0].apiSealedContent).toBeUndefined();
    expect(msgs[0].apiSealedBy).toBeUndefined();
    expect(msgs[1].apiSealedContent).toBeUndefined();
    expect(msgs[2].apiSealedContent).toBe('sealed-sub');
    expect(shared.apiSealedBy).toBe('toolBudget');
  });

  it('does not treat pressureClear or resultBudget as legacy seals', () => {
    const msgs: UnifiedMessage[] = [
      { role: 'tool', toolCallId: 'p', content: 'x', apiSealedContent: 'stub', apiSealedBy: 'pressureClear' },
      { role: 'tool', toolCallId: 'r', content: 'x', apiSealedContent: 'view', apiSealedBy: 'resultBudget' },
    ];
    expect(releaseLegacyToolBudgetSeals(msgs)).toBe(0);
    expect(isToolBudgetSealed(msgs[0])).toBe(false);
  });
});

describe('truncateOldSubAgentResult', () => {
  it('preserves header before summary marker', () => {
    const content = `header\nsummary:\n${'s'.repeat(500)}`;
    const truncated = truncateOldSubAgentResult(content);
    expect(truncated).toContain('header\nsummary:\n');
  });
});

describe('sealSubAgentResultsForApi', () => {
  it('keeps current worker receipts and risks, guarding unrelated output and failures', () => {
    const messages: UnifiedMessage[] = [];
    for (let i = 0; i < 12; i++) {
      const id = String(i || 1); // Call IDs can be reused in a later exchange.
      messages.push({role:'assistant',content:'',toolCalls:[{id,name:i===0?'read_file':'task',arguments:{}}]},
        {role:'tool',toolCallId:id,content:'[Agent Result] agent=general id=' + id + ' status=' +
          (i===1?'failed':'completed') + '\ncommands: check → exit 0\n--- report ---\n' +
          'summary ' + 'x'.repeat(4000) + 'remaining risk'});
    }
    sealSubAgentResultsForApi(messages);
    expect(messages[1].apiSealedContent).toBeUndefined();
    expect(messages[3].apiSealedContent).toBeUndefined();
    expect(messages[5].apiSealedContent).toContain('commands: check → exit 0');
    expect(messages[5].apiSealedContent).toContain('remaining risk');
    expect(messages[5].apiSealedContent!.length).toBeLessThan(1000);
    expect(messages[5].content!.length).toBeGreaterThan(4000);
    expect(messages.at(-1)?.apiSealedContent).toBeUndefined();
  });

  it('writes apiSealedContent without changing content', () => {
    const body = `agent\nsummary:\n${'s'.repeat(500)}`;
    const msgs: UnifiedMessage[] = Array.from({ length: 8 }, (_, i) => ({
      role: 'tool' as const,
      content: `[SubAgent Result]\nitem-${i}\n${body}`,
      toolCallId: `sub-${i}`,
    }));

    sealSubAgentResultsForApi(msgs);

    expect(msgs[0].content).toContain('[SubAgent Result]');
    expect(msgs[0].apiSealedContent).toBeDefined();
    expect(msgs[0].apiSealedBy).toBe('subAgent');
    expect(msgs[0].apiSealedContent).not.toBe(msgs[0].content);
  });

  it('skips sub-agent results that already carry another seal', () => {
    const msgs: UnifiedMessage[] = Array.from({ length: 8 }, (_, i) => ({
      role: 'tool' as const,
      content: `[SubAgent Result]\nitem-${i}\nagent\nsummary:\n${'s'.repeat(500)}`,
      toolCallId: `sub-${i}`,
    }));
    msgs[0] = { ...msgs[0], apiSealedContent: 'budget-view', apiSealedBy: 'resultBudget' };

    sealSubAgentResultsForApi(msgs);

    expect(msgs[0].apiSealedContent).toBe('budget-view');
    expect(msgs[0].apiSealedBy).toBe('resultBudget');
  });

  it('detects legacy sub-agent seal via content marker', () => {
    const legacy = 'head\n...[旧子代理摘要已裁剪，原始长度 9 字符]';
    const msg: UnifiedMessage = {
      role: 'tool',
      content: '[SubAgent Result]\nfull',
      toolCallId: 'sub-0',
      apiSealedContent: legacy,
    };
    expect(isSubAgentSealed(msg)).toBe(true);
    expect(isToolBudgetSealed(msg)).toBe(false);
  });
});
