/** Browser + real settings router, with a small offline registry and no provider calls. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import { createMcpStatusRouter } from '../src/web/routes/mcp-status.js';
import { registeredDefinition } from '../src/mcp/tool-catalog.js';
import type { MCPManager } from '../src/mcp/mcp-manager.js';

const server = 'team_docs';
const read = async (file: string) => JSON.parse(await readFile(new URL(file, import.meta.url), 'utf8'));
const base: {entries: {name:string; description:string}[]} = await read('discovery-eval-cases.json');
const colloquial: {query:string; expected:string; exclude:string[]}[] = await read('discovery-colloquial-zh.json');
const config = {command:'fixture', toolAliases:{get_release_notes:['迭代周报']}};
const tools = [
  {name:'get_release_notes',description:'Read release notes for a version'},
  {name:'publish_release',description:'Publish a release'},
  {name:'deploy',description:'Deploy to production'},
  ...base.entries.map(t => ({...t, name:t.name.slice(4)})),
].map(t => ({...t, inputSchema:{type:'object' as const}}));
let calls = 0;
const manager = {
  whenReady: async () => {},
  getConfigPath: () => 'offline-fixture',
  getServerInfos: () => [{name:server, status:'ready', config, tools}],
  getRegisteredTools: () => tools.map(t => ({
    definition:registeredDefinition(server, config, t, t.description),
    handler:() => { calls++; throw new Error('No tool may run during preview'); },
  })),
} as unknown as MCPManager;

const app = express();
const vite = await createServer({configFile:false, root:path.resolve('src/public'),
  server:{middlewareMode:true, hmr:false, watch:null}, logLevel:'error'});
app.use(express.json());
app.get('/api/mcp/servers/:name/config', (_req,res) => {res.json({success:true,config});});
app.use('/api/mcp', createMcpStatusRouter(manager));
app.get('/', (_req,res) => {
  res.send('<!DOCTYPE html><meta charset="utf-8"><link rel="stylesheet" href="/css/style.css">' +
    '<div class="config-page" id="app"></div><script type="module">' +
    'import {McpConfigPanel} from "/js/config-mcp-panel.ts";McpConfigPanel.render(document.querySelector("#app"))</script>');
});
app.use(vite.middlewares);
const host = app.listen(0, '127.0.0.1');
try {
  await once(host,'listening');
  const address = host.address();
  assert(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  const browser = await chromium.launch({headless:true});
  try {
    for (const width of [390,1280]) {
      const page = await browser.newPage({viewport:{width,height:850}});
      const errors:string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      page.setDefaultTimeout(6000);
      await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      await page.goto(origin);
      if (width < 720) await page.locator('.config-list-item').first().click();
      const input = page.locator('.mcp-search input:visible');
      const first = page.locator('.mcp-search ol li:visible').first();
      const editor = page.locator('#mcp-config-editor:visible');
      await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('#mcp-config-editor')?.value.includes('fixture'));
      const draft = '{"command":"unfinished"}';
      await editor.fill(draft);
      await input.fill('查看某个版本的发布说明');
      await input.press('Enter');
      assert.equal(await first.innerText(), 'mcp_team_docs_get_release_notes');
      assert.equal(await page.locator('.mcp-search li:visible').count(),1);
      await input.fill('迭代周报');
      await page.locator('.mcp-search button:visible').click();
      assert.equal(await first.innerText(), 'mcp_team_docs_get_release_notes');
      for (const {query, expected, exclude} of colloquial) {
        await input.fill(query);
        await input.press('Enter');
        assert.equal(await first.innerText(), 'mcp_' + server + '_' + expected.slice(4), query);
        const matches = await page.locator('.mcp-search ol li:visible').allInnerTexts();
        for (const name of exclude) assert(!matches.includes('mcp_' + server + '_' + name.slice(4)),query);
      }
      console.log('PASS', width, colloquial.length, 'Chinese queries and exclusions in settings');
      await input.fill('天气预报');
      await input.press('Enter');
      await page.locator('.mcp-search [role=status]').filter({hasText:'toolAliases'}).waitFor();
      await input.fill('');
      assert.equal(await editor.inputValue(),draft);
      assert.equal(await page.locator('.mcp-search ol:visible').count(),0);
      assert(await page.locator('.mcp-search:visible').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
      assert.deepEqual(errors, []);
      await page.close();
      console.log('PASS', width, 'read-only MCP preview, aliases, no matches, clear, preserve draft');
    }
    assert.equal(calls,0);
  } finally {await browser.close();}
} finally {
  host.close();
  await vite.close();
}
