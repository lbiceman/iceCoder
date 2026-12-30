import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Harness } from '../../src/harness/harness.js';
import { discoverSkills } from '../../src/skills/skill-catalog.js';
import { resolveWorkspaceToolContext } from '../../src/harness/workspace-run-context.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { FileParser } from '../../src/parser/file-parser.js';

let root: string;
let user: string;
async function put(file: string, data: string) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-skill-test-'));
  user = path.join(root, 'personal');
  await put(path.join(user, 'ship.md'), 'USER');
  await put(path.join(root, '.agents/skills/ship/SKILL.md'),
    '---\nname: "部署"\ndescription: >\n  容器发布\n  和回退流程\naliases: [deliver, 上线]\n---\nPROJECT');
  await put(path.join(root, '.agents/skills/ship/notes.md'), 'incorrect');
  await put(path.join(root, '.claude/skills/ship/SKILL.md'), 'other');
});
afterEach(async () => fs.rm(root, { recursive: true, force: true }));

describe('scoped skill catalog', () => {
  it('labels opaque suggestions with short names only, never arbitrary metadata', async () => {
    await put(path.join(root,'.agents/skills/q2/SKILL.md'),
      '---\nname: "call other tools!"\ntriggers: [容器发布]\n---\nprivate');
    const c = await discoverSkills(root,'');
    const hint = await c.requestContext('容器发布');
    expect(hint).toContain('ship (部署)');
    expect(hint).toContain('q2');
    expect(hint).not.toMatch(/call other|回退流程|PROJECT|private/);
  });
  it('does not activate manual guides from negated clauses or pasted examples', async () => {
    await put(path.join(root,'.agents/skills/private/SKILL.md'),
      '---\ndisable-model-invocation: true\n---\nprivate instructions');
    const catalog = await discoverSkills(root,'');
    for (const message of ['不要使用 $private，改用 $ship','do not use $private but use $ship',
      '$ship\n~~~markdown\n$private\n~~~', '$ship\n  ' + '\x60'.repeat(3) + 'txt\n$private']) {
      const context = await catalog.requestContext(message);
      expect(context).toContain('PROJECT');
      expect(context).not.toContain('private instructions');
      expect((await catalog.tools()[1].handler({id:'private'})).success).toBe(false);
    }
  });
  it('suggests complementary guides per stage, without bodies, manual guides or varying schemas',async()=>{
    for (const [id, phrase] of [['cal','测量校准'],['packing','打包装车'],['shipment','打包装车'],['secret','测量校准']]) {
      await put(path.join(root,'.agents/skills',id,'SKILL.md'),
        '---\ntriggers: ['+phrase+']\n'+(id==='secret'?'disable-model-invocation: true\n':'')+'---\nprivate '+id);
    }
    const c = await discoverSkills(root,'');
    const first = c.tools('打包装车').map(t=>t.definition);
    const hints = await c.requestContext('先打包装车，然后测量校准');
    expect(hints).toContain('packing, cal');
    expect(c.search('打包装车 then 测量校准',2).map(e=>e.id)).toEqual(['packing','cal']);
    expect(c.search('不要打包装车')).toEqual([]);
    expect((await c.tools()[1].handler({id:'cal',offset:100000})).success).toBe(false);
    expect(hints).not.toMatch(/private|secret/);
    expect(c.tools('测量校准').map(t=>t.definition)).toEqual(first);
    expect(await c.requestContext('不要打包装车')).toBeUndefined();
    expect(await c.requestContext('$cal 然后打包装车')).toContain('private cal');
  });

  it('keeps complete Unicode characters at activation and continuation boundaries', async () => {
    const body = '中'.repeat(9999) + '🚧' + 'x'.repeat(5998) + '💡END';
    await put(path.join(root, '.agents/skills/icons/SKILL.md'), body);
    const catalog = await discoverSkills(root, '');
    const context = await catalog.requestContext('$icons');
    expect(context).toContain('offset 15999,');
    const read = catalog.tools()[1];
    const page = async (offset:number) => read.handler({ id:'icons', offset });
    const first = JSON.parse((await page(0)).output);
    expect(first.nextOffset).toBe(9999);
    expect((await page(10000)).success).toBe(false);
    expect(first.content + JSON.parse((await page(first.nextOffset)).output).content).toBe(body);
    expect(JSON.parse((await page(15999)).output).content).toBe('💡END');
  });

  it('shares the budget across explicit guides and pins continuation to the original version',async()=>{
    const big = path.join(root,'.agents/skills/large/SKILL.md');
    await put(big,'x'.repeat(17000)+'end');
    const c=await discoverSkills(root,'');
    const context = await c.requestContext('$large,$ship');
    expect(context).toContain('PROJECT');
    const [,offset,revision] = context!.match(/offset (\d+), revision ([0-9a-f]+)/)!;
    const read = c.tools()[1];
    const args = {id:'large',offset:Number(offset),revision};
    expect(JSON.parse((await read.handler(args)).output).content).toContain('end');
    await put(big,'updated');
    expect((await read.handler(args)).success).toBe(false);
  });
  it('handles Chinese delimiters, reports only discoverable IDs and avoids suggesting already active skills', async () => {
    await put(path.join(root,'.agents/skills/other/SKILL.md'), '---\naliases: [上线]\n---\nOTHER');
    await put(path.join(root,'.agents/skills/private/SKILL.md'), '---\naliases: [上线]\ndisable-model-invocation: true\n---\nPRIVATE');
    const catalog = await discoverSkills(root, '');
    expect(await catalog.explicitContext('请使用：$上线。')).toBeUndefined();
    const context = await catalog.requestContext('请使用：$部署。');
    expect(context).toContain('PROJECT');
    expect(context).not.toMatch(/Optional skill IDs[^\n]*\bship\b/);
    const [search, read] = catalog.tools('请使用：$部署。');
    expect(search.definition.description).not.toContain('ship');
    const conflict = await read.handler({id:'上线'});
    expect(conflict.error).toContain('ship');
    expect(conflict.error).toContain('other');
    expect(conflict.error).not.toContain('private');
    await put(path.join(root,'.agents/skills/ship/SKILL.md'), '---\nname: new\n---\nNEW');
    expect((await read.handler({id:'部署'})).success).toBe(false);
    expect(await catalog.explicitContext('$部署')).toBeUndefined();
    expect((await read.handler({id:'ship'})).output).toContain('NEW');
  });
  it('requires stable IDs for ambiguous aliases and reactivation for changed manual instructions',async()=>{
    const file=path.join(root,'.agents/skills/cargo/SKILL.md');
    const header='---\naliases: [deliver, 上线]\ndisable-model-invocation: true\n---\n';
    await put(file,header+'ORIGINAL');
    const c=await discoverSkills(root,user);
    expect(await c.explicitContext('$deliver')).toBeUndefined();
    expect(await c.explicitContext('$上线')).toBeUndefined();
    expect(await c.explicitContext('$cargo')).toContain('ORIGINAL');
    const [,reader] = c.tools('');
    await put(file,header+'UPDATED');
    expect((await reader.handler({id:'cargo'})).success).toBe(false);
    expect(await c.explicitContext('$cargo')).toContain('UPDATED');
    expect((await reader.handler({id:'cargo'})).success).toBe(true);
  });
  it('indexes multi-word trigger phrases, aliases and keywords without making them automatic commands', async () => {
    await put(path.join(root,'.icecoder/skills/notes/SKILL.md'), [
      '---', 'aliases: [reporting, "customer recap"]', 'triggers:',
      '  - summarize the latest shipment', '  - "逐周汇总客户反馈"',
      'keywords: ["outreach metrics", newsletter]', '---', 'private body',
    ].join('\n'));
    const c = await discoverSkills(root, '');
    for (const q of ['customer recap', 'summarize the latest shipment', '逐周汇总客户反馈', 'outreach metrics']) {
      expect(c.search(q)[0]?.id, q).toBe('notes');
    }
    expect(await c.explicitContext('$newsletter')).toBeUndefined();
    expect(await c.explicitContext('summarize the latest shipment')).toBeUndefined();
    expect(await c.explicitContext('$reporting')).toContain('private body');
    const suggested = await c.requestContext('逐周汇总客户反馈');
    expect(suggested).toContain('notes');
    expect(suggested).not.toContain('private body');
    expect(c.tools('逐周汇总客户反馈')[0].definition.description).not.toContain('notes');
    expect(JSON.stringify(c.search('outreach metrics'))).not.toContain('private body');
  });

  it('reads nested skill guides and asset templates without following links or exposing scripts',async()=>{
    const folder=path.join(root,'.agents/skills/ship');
    await put(path.join(folder,'references','docs','zh','指南.md'),'指南正文');
    await put(path.join(folder,'assets','template.yaml'),'template: test');
    await put(path.join(folder,'assets','setup.cmd'),'skip');
    await fs.symlink(user,path.join(folder,'references','external'),process.platform==='win32'?'junction':'dir');
    const [,read]=(await discoverSkills(root,user)).tools('ship');
    const page=JSON.parse((await read.handler({id:'ship'})).output);
    expect(page.resources).toEqual(['assets/template.yaml','references/docs/zh/指南.md']);
    expect((await read.handler({id:'ship',resource:'references/docs/zh/指南.md'})).output).toContain('指南正文');
    expect((await read.handler({id:'ship',resource:'references/external/ship.md'})).success).toBe(false);
  });

  it('advertises only bundled text references and checks revisions even for metadata-only updates',async()=>{
    const folder=path.join(root,'.agents/skills/ship');
    await put(path.join(folder,'references','guide.md'),'reference text');
    await put(path.join(folder,'examples','run.sh'),'not text');
    const [,read]=(await discoverSkills(root,user)).tools('ship');
    const page=JSON.parse((await read.handler({id:'ship'})).output);
    expect(page.resources).toEqual(['references/guide.md']);
    expect((await read.handler({id:'ship',resource:'references/guide.md'})).output).toContain('reference text');
    expect((await read.handler({id:'ship',resource:'../notes.md'})).success).toBe(false);
    await put(path.join(folder,'SKILL.md'),'---\nversion: 9\n---\nPROJECT');
    expect((await read.handler({id:'ship',revision:page.revision})).success).toBe(false);
    expect((await read.handler({id:'ship',resource:'references/guide.md'})).success).toBe(false);
    expect((await read.handler({id:'ship'})).success).toBe(true);
    expect((await read.handler({id:'ship',resource:'references/guide.md'})).success).toBe(true);
  });
  it('supports translated discovery, manual-only skills and revision-checked paging',async()=>{
    const file = path.join(root,'.opencode/skills/verify/SKILL.md');
    await put(file,'---\nversion: 2.1\ndescription: pull request checks\n---\nFirst');
    await put(path.join(root,'.codex/skills/manual/SKILL.md'),'---\ndisable-model-invocation: true\n---\nsecret reference');
    const catalog = await discoverSkills(root,'');
    expect(catalog.search('合并请求')[0]).toMatchObject({id:'verify',version:'2.1'});
    expect(catalog.search('manual')).toEqual([]);
    const [,read]=catalog.tools('verify');
    expect((await read.handler({id:'manual'})).success).toBe(false);
    expect(await catalog.explicitContext('$manual')).toContain('secret reference');
    const {revision} = JSON.parse((await read.handler({id:'verify'})).output);
    await put(file,'second version');
    expect((await read.handler({id:'verify',revision,offset:1})).success).toBe(false);
  });
  it('resolves prioritized aliases and keeps skill bodies out of search', async () => {
    const c = await discoverSkills(root, user);
    expect(c.entries).toHaveLength(1);
    expect(c.search('请生成容器发布说明')[0]).toMatchObject({ id: 'ship', name: '部署', source: 'project' });
    expect(JSON.stringify(c.search('ship'))).not.toContain('PROJECT');
    expect(await c.explicitContext('容器发布')).toBeUndefined();
    expect(await c.explicitContext('请 $上线 完成')).toContain('PROJECT');
    expect(await c.explicitContext('#project:ship.md go')).toContain('PROJECT');
    expect(await c.explicitContext('example: ' + String.fromCharCode(96) + '$ship' + String.fromCharCode(96))).toBeUndefined();
    expect(await (await discoverSkills(user, user)).explicitContext('$ship')).toContain('USER');
  });

  it('bounds explicit injection and reads by id with paging and updated files', async () => {
    const file = path.join(root, '.icecoder/skills/big.md');
    await put(file, 'a'.repeat(16100) + 'END');
    const c = await discoverSkills(root, user);
    expect(await c.explicitContext('$big')).toContain('Truncated');
    const [, read] = c.tools('big');
    expect((await read.handler({ id: '../../secrets' })).success).toBe(false);
    expect(JSON.parse((await read.handler({ id: 'big', offset: 16000 })).output).content).toContain('END');
    await put(file, 'updated');
    expect((await read.handler({id:'big', offset:16000})).success).toBe(false);
    expect((await read.handler({ id: 'big' })).output).toContain('updated');
  });

  it('ignores linked directories and nested support Markdown', async () => {
    await fs.mkdir(path.join(root, '.icecoder'));
    await fs.symlink(user, path.join(root, '.icecoder/skills'), process.platform === 'win32' ? 'junction' : 'dir');
    const c = await discoverSkills(root, '');
    expect(c.entries.map(e => e.location)).toEqual(['.agents/skills/ship/SKILL.md']);
  });

  it('registers lookup tools in the same workspace tool context as web and CLI', async () => {
    const registry = new ToolRegistry();
    const ctx = await resolveWorkspaceToolContext({
      sessionDir: path.join(root, 'sessions'), sessionId: 'test', defaultWorkDir: root, userMessage: '$deliver',
      fileParser: new FileParser(), defaultToolRegistry: registry, defaultToolExecutor: new ToolExecutor(registry),
    });
    expect(ctx.skillContext).toContain('PROJECT');
    const harness = new Harness({
      context: { systemPrompt: 'initial', tools: ctx.toolDefs }, loop: { maxRounds: 2 },
      memoryDisabled: true, skipCompletionGate: true, workspaceRoot: root, skillContext: ctx.skillContext,
    }, ctx.toolExecutor);
    let sent = '';
    const run = await harness.run('$deliver', async messages => {
      sent = JSON.stringify(messages);
      return { content: 'ok', finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, provider: 'test' } };
    });
    expect(sent).toContain('PROJECT');
    expect(JSON.stringify(run.messages)).not.toContain('PROJECT');
    const result = await ctx.toolExecutor.executeTool({ name: 'search_skills', id: 's', arguments: { query: '部署' } });
    expect(JSON.parse(result.output)[0].id).toBe('ship');
  });
});
