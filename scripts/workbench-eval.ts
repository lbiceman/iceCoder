/** Offline browser integration. GitHub endpoints are fixtures; no credentials, user data or live PRs. */
import { createServer, preview } from 'vite';
import path from 'node:path';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import type { Delivery } from '../src/types/github-delivery.js';

const dir=process.env.ICE_WORKBENCH_SCREENSHOTS;
async function closeActiveTab(page: import('playwright').Page) {
  const dock = page.locator('.workspace-dock');
  await dock.locator('.workspace-tab-picker').click();
  await dock.locator('.workspace-tab-choice:has([aria-current=true]) .preview-icon').click();
}
if(dir)await mkdir(dir,{recursive:true});
const app=await createServer({configFile:false,root:path.resolve('src/public'),
  server:{host:'127.0.0.1',port:0,hmr:false,watch:null},logLevel:'error'});
const production = process.argv.includes('--production') ? await preview({
  configFile:false, build:{outDir:path.resolve('dist/public')},
  preview:{host:'127.0.0.1',port:0}, logLevel:'error',
}) : undefined;
try{
  await app.listen();
  const origin=new URL(app.resolvedUrls!.local[0]).origin;
  const spaOrigin = production ? new URL(production.resolvedUrls!.local[0]).origin : origin;
  const browser=await chromium.launch({headless:true});
  try{
    // Open the real SPA on a fresh page, before any hash or route listeners exist.
    for (const width of [390, 768, 769, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 844 } });
      page.setDefaultTimeout(7000);
      const errors: string[] = [];
      const demo = width === 390 || width === 1280;
      let harness: (state:string) => void;
      let chatConnections = 0;
      let sendMode: (data: object) => void;
      let overviews = 0;
      let earlierCheckpoints = 0;
      const etlPrefs: Record<string,unknown> = {};
      let rejectPetChange = false;
      let selectedModel = 'demo-alpha';
      const modelSwitches: string[] = [];
      let messagesSent = 0;
      let releaseFirstSwitch: () => void;
      const firstSwitch = new Promise<void>(resolve => { releaseFirstSwitch = resolve; });
      const answers: boolean[] = [];
      const receiptAnswers: {id:string; approved:boolean}[] = [];
      if (width === 1280) {
        await page.context().grantPermissions(['clipboard-read','clipboard-write']);
        // Electron's contextBridge freezes the exposed object.
        await page.addInitScript(() => {
          (window as any).iceDesktop = Object.freeze({
            windowMinimize() {},
            windowChrome: 'overlay',
            windowControls: false,
            async windowEdit(command: string) {
              if (command === 'paste') document.execCommand('insertText', false, await navigator.clipboard.readText());
              else document.execCommand(command);
            },
            async windowGetChromeState() { return { version:'1.2.3-test', focused:true, maximized:false }; },
            onTaskDoneNotifyClick() { (window as any).notifyBound = true; },
          });
        });
      }
      page.on('pageerror', e => { console.error(e.stack); errors.push(e.message); });
      await page.routeWebSocket('**/*', ws => {
        if (new URL(ws.url()).pathname === '/api/workspace/terminal') {
          ws.send(JSON.stringify({ready:true,cwd:'D:/projects/checkout',shell:'test'}));
          ws.send(JSON.stringify({data:'Listening on http://127.0.0.1:52123/\r\n'}));
          return;
        }
        chatConnections++;
        harness = state => ws.send(JSON.stringify({type:'harness_state',sessionId:'default',state}));
        ws.onMessage(raw => {
          const message = JSON.parse(raw.toString());
          if (message.type === 'message') messagesSent++;
          if (message.confirmId === 'mcp-ui') answers.push(message.approved);
          if (message.confirmId?.startsWith('receipt-ui-')) {
            receiptAnswers.push({id:message.confirmId,approved:message.approved});
          }
          if (message.type === 'switch_session') ws.send(JSON.stringify({type:'session_switched',ok:true,
            sessionId:message.sessionId,workspaceRoot:'D:/projects/checkout',defaultWorkDir:'D:/projects/checkout'}));
        });
        sendMode = data => ws.send(JSON.stringify({sessionId:'default',idempotent:true,...data}));
        if (demo) ws.send(JSON.stringify({ type:'connected',activeSessionId:'default',features:{executionPlan:true},
          workspaceRoot:'D:/projects/checkout',defaultWorkDir:'D:/projects/checkout' }));
      });
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin === 'http://127.0.0.1:52123') {
          if (url.pathname === '/entry.js') return route.fulfill({contentType:'text/javascript',body:
            'localStorage.setItem("preview-demo","ok"); document.querySelector("main").textContent="Local module loaded";'});
          return route.fulfill({contentType:'text/html',body:'<main></main><script type="module" src="/entry.js"></script>'});
        }
        if (url.origin === 'https://docs.example.org') return route.fulfill({contentType:'text/html',body:
          '<main>Documentation</main><input aria-label="draft">'});
        if (url.origin !== spaOrigin) return route.abort();
        if (url.pathname.endsWith('/context-insights')) return route.fulfill({ json: {
          tokens: { conversation: 123, tools: 200, memory: 2, summary: 5, runtime: 6 },
          memories: [], saved: 25, messages: 6,
        } });
        if (url.pathname === '/api/config' && route.request().method() === 'GET') {
          return route.fulfill({json:{iceEtlPrefs:etlPrefs, providers:width === 1280 ? [
            {id:'fixture',modelName:'demo-alpha,demo-beta,demo-gamma',activeModelName:selectedModel,
              apiUrl:'https://fixture.invalid/v1',apiMode:'responses',isDefault:true},
          ] : []}});
        }
        if (url.pathname === '/api/config/active-model') {
          assert.equal(route.request().method(),'PATCH');
          const body = route.request().postDataJSON();
          assert.deepEqual(Object.keys(body).sort(),['activeModelName','providerId']);
          assert.equal(body.providerId,'fixture');
          modelSwitches.push(body.activeModelName);
          if (modelSwitches.length === 1) await firstSwitch;
          selectedModel = body.activeModelName;
          if (modelSwitches.length === 3) return route.abort('failed');
          return route.fulfill({json:{success:true}});
        }
        if (url.pathname === '/api/config/ice-etl-prefs' && route.request().method() === 'PATCH') {
          const patch = route.request().postDataJSON().iceEtlPrefs;
          if (rejectPetChange && 'showPet' in patch) {
            rejectPetChange = false;
            return route.fulfill({status:503,json:{success:false,error:'Save failed'}});
          }
          Object.assign(etlPrefs,patch);
          return route.fulfill({json:{success:true,iceEtlPrefs:etlPrefs}});
        }
        if (url.pathname === '/api/workspace/search') return route.fulfill({json:{
          entries:[{relativePath:'index.ts', name:'index.ts',isDirectory:false}],
        }});
        if (url.pathname === '/api/workspace/browse') {
          const workspaceRoot = 'D:/projects/checkout';
          const nested = url.searchParams.get('dir') === 'src';
          return route.fulfill({json:{workspaceRoot, entries:[
            {name:'index.ts',path:workspaceRoot + (nested ? '/src/index.ts' : '/index.ts'),isDirectory:false},
            ...nested ? [] : [{name:'src',path:workspaceRoot+'/src',isDirectory:true}],
          ]}});
        }
        if (url.pathname === '/api/workspace/relations') {
          const {action, path, line} = route.request().postDataJSON();
          assert.equal(path, 'src/index.ts');
          assert.equal(line, 2);
          const label = action === 'references' ? 'useValue()' : 'calculate';
          const locations = [{path:'src/index.ts',line:1,column:1,label}];
          if (action === 'references') {
            for (let i=1;i<7;i++) locations.push({path:'src/index.ts',line:1,column:1,label:'helper'+i});
          }
          return route.fulfill({json:{locations,total:locations.length}});
        }
        if (url.pathname === '/api/workspace/text') {
          assert(['index.ts', 'src/index.ts'].includes(route.request().postDataJSON().path));
          if (width === 1280 && route.request().postDataJSON().path === 'index.ts') {
            const text = ['one','two','function demo() {', ...Array.from({length:9994}, (_, i) => '// row ' + (i + 4)), '}', '// row 9999', '// row 10000'].join('\n');
            return route.fulfill({json:{text,bytes:text.length,truncated:false}});
          }
          return route.fulfill({json:{text:'one\ntwo',bytes:7,truncated:false}});
        }
        if (demo && url.pathname === '/api/sessions') return route.fulfill({json:{
          activeSessionId:'default',defaultWorkDir:'D:/projects/checkout',
          sessionRunStates:[{sessionId:'monitor',phase:'running'}],
          sessions:[
            {id:'default',title:'New',messageCount:0,updatedAt:3},
            {id:'recent',title:'核对结算结果',messageCount:0,lastActivityAt:Date.now()-3600000,updatedAt:2},
            {id:'empty',title:'无消息的会话',messageCount:0,lastActivityAt:0,updatedAt:5},
            {id:'monitor',title:'运行集成测试',messageCount:6,updatedAt:1},
          ],
        }});
        if (url.pathname === '/api/sessions/default/checkpoints') return route.fulfill({json:{
          entries: [
            ...Array.from({length: earlierCheckpoints}, (_, i) => ({
              messageId: 'earlier-' + i, preview: '早期记录 ' + i, userMessageTime: new Date(2026, 0, 1, 10, i).getTime(),
            })),
            ...['核对结算结果', '修复金额精度', '补充边界测试'].map((preview, i) => ({
              messageId: 'step-' + i, preview, userMessageTime: new Date(2026, 0, 1, 14, 8 + i * 6).getTime(), isCursor: i === 2,
            })),
          ],
          changedFiles: [{ path: 'src/index.ts', op: '修改' }, { path: 'index.ts', op: '新建' }],
        }});
        if (url.pathname === '/api/sessions/default/review') {
          if (url.searchParams.get('view') === 'overview') {
            overviews++;
            return route.fulfill({json:{branch:'fix/validation',changed:2}});
          }
          if (url.searchParams.has('path')) {
            return route.fulfill({json:{header:'diff --git a/index.ts b/index.ts',hunks:['@@ -1,1 +1,2 @@\n one\n+two\n'], writable:false}});
          }
          return route.fulfill({json:{branch:'fix/validation',files:[
            {path:'index.ts', staged:false, status:'M'}, {path:'src/index.ts',staged:false,status:'M'},
          ],head:'abc',revision:'rev1'}});
        }
        if (url.pathname.startsWith('/api/')) return route.fulfill({json: url.pathname === '/api/sessions' ? { sessions: [] } : {}});
        return route.continue();
      });
      await page.goto(spaOrigin + '/');
      await page.locator('#page-container > *:visible').first().waitFor();
      assert.equal(await page.locator('html').getAttribute('data-shell'), width <= 768 ? 'mobile' : 'desktop');
      if (production) {
        const startup = await page.evaluate(() => performance.getEntriesByType('resource')
          .filter(r => new URL(r.name).pathname.endsWith('.js'))
          .map(r => ({url:new URL(r.name).pathname,size:(r as PerformanceResourceTiming).decodedBodySize})));
        assert(startup.length > 0 && !startup.some(r=>/\/(tasks|knowledge|stats-page|review-panel|workbench)-/.test(r.url)));
        console.log('Startup JS',width,startup.reduce((sum,r)=>sum+r.size,0),'bytes');
      }
      if (demo) {
        const project = page.locator('.ice-current-project:visible').filter({hasText:'fix/validation'}).first();
        await project.waitFor();
        if (width === 1280) {
          const chip = page.locator('#chip-model');
          for (const name of ['demo-beta','demo-gamma']) {
            await chip.click();
            await page.getByText(name,{exact:true}).first().click();
          }
          const draft = page.locator('#chat-input');
          await draft.fill('keep this pending draft');
          await draft.press('Enter');
          assert.equal(await draft.inputValue(),'keep this pending draft');
          assert.equal(messagesSent,0);
          await draft.fill('');
          releaseFirstSwitch!();
          await chip.filter({hasText:'demo-gamma'}).waitFor();
          assert.deepEqual(modelSwitches,['demo-beta','demo-gamma']);
          assert.equal(selectedModel,'demo-gamma');
          console.log('PASS rapid model switching');
          await chip.click();
          await page.getByText('demo-alpha',{exact:true}).first().click();
          await chip.filter({hasText:'demo-alpha'}).waitFor();
          assert.deepEqual(modelSwitches,['demo-beta','demo-gamma','demo-alpha']);
          assert.equal(await chip.getAttribute('aria-busy'),null);
          console.log('PASS retained draft during switch and recovered lost model receipt without replay');
          await page.evaluate(()=>{
            const ws = (window as any).ChatWebSocket;
            const original = ws.sendMessage;
            ws.sendMessage = () => { ws.sendMessage = original; return false; };
          });
          await draft.fill('recover rejected enqueue');
          await draft.press('Enter');
          assert.equal(await draft.inputValue(),'recover rejected enqueue');
          assert.equal(messagesSent,0);
          assert.equal(await page.getByText('recover rejected enqueue',{exact:true}).filter({visible:true}).count(),0);
          await draft.fill('');
          console.log('PASS rejected enqueue preserves composer without a phantom message');
        }
        const expand = page.getByRole('button', {name:/展开右侧工作区|Show side workspace/});
        const collapse = page.getByRole('button', {name:/收起工作区|Hide workspace/});
        const dock = page.locator('.app-preview');
        const shellChip = page.locator('.composer-toolbar-end #shell-collab-indicator');
        const agentChip = page.locator('#agent-mode-indicator');
        assert.equal(await page.locator('#shell-mode-chip-bar').count(), 0);
        sendMode!({type:'agent_mode_entered',agent:{id:'writer',name:'Writer'}});
        await agentChip.waitFor();
        sendMode!({type:'shell_collab_entered',shellCollabActive:true});
        await shellChip.waitFor();
        assert.equal(await shellChip.innerText(), 'Shell');
        assert.equal(await agentChip.isVisible(), false);
        assert.equal(await shellChip.locator('button').count(), 0);
        const chipBounds = (await shellChip.boundingBox())!;
        const sendBounds = (await page.locator('#btn-send').boundingBox())!;
        assert(chipBounds.x >= 0 && chipBounds.x + chipBounds.width < sendBounds.x && sendBounds.x + sendBounds.width <= width);
        assert(Math.abs(chipBounds.y - sendBounds.y) < 6);
        if (dir) await page.screenshot({path:path.join(dir,'shell-chip-'+width+'.png')});
        sendMode!({type:'shell_collab_entered',shellCollabActiveBySession:{other:true}});
        await agentChip.waitFor();
        assert.equal(await shellChip.isVisible(), false);
        sendMode!({type:'agent_mode_exited',agentModeActive:false});
        await agentChip.waitFor({state:'hidden'});
        console.log('PASS',width,'Shell and agent chips share the bottom toolbar');
        assert.equal(await page.locator('.composer-toolbar [data-workspace-tool=toggle]').count(), 0);
        const corner = (await expand.boundingBox())!;
        assert(corner.y >= 0 && corner.y < 60 && corner.x + corner.width >= width - 18);
        if (width === 390) {
          const theme = (await page.locator('.mobile-top-bar-theme-btn').boundingBox())!;
          assert(theme.x + theme.width <= corner.x);
        } else {
          const caption = (await page.locator('.window-caption').boundingBox())!;
          const actions = (await page.locator('.caption-actions').boundingBox())!;
          const drag = (await page.locator('.window-caption-drag').boundingBox())!;
          assert(drag.x >= actions.x + actions.width && drag.width > 0 && drag.height === caption.height);
          assert(corner.y >= caption.y + caption.height);
          assert.equal(await page.locator('.window-caption-title').count(), 0);
          const globalSearch = page.locator('.caption-sidebar + .caption-search');
          await globalSearch.click();
          await page.locator('.workspace-quick input:focus').waitFor();
          const firstMatch = page.locator('.workspace-quick [role=option]').first();
          await page.keyboard.press('PageDown');
          assert.equal(await firstMatch.getAttribute('aria-selected'),'false');
          await page.keyboard.press('PageUp');
          assert.equal(await firstMatch.getAttribute('aria-selected'),'true');
          await page.keyboard.press('Escape');
          assert(await globalSearch.evaluate(el => el === document.activeElement));
          await page.locator('.caption-sidebar').click();
          await page.locator('.chat-session-sidebar').waitFor({state:'hidden'});
          await page.keyboard.press('Control+b');
          await page.locator('.chat-session-sidebar').waitFor();
          await page.locator('.caption-menu > button').last().hover();
          await page.getByRole('menuitem',{name:/关于 iceCoder|About iceCoder/}).click();
          await page.locator('.modal-body').filter({hasText:'1.2.3-test'}).waitFor();
          await page.keyboard.press('Control+Backquote');
          assert.equal(await page.locator('.workspace-console').count(),0);
          if (dir) await page.screenshot({path:path.join(dir,'about.png'),animations:'disabled'});
          await page.locator('.modal-btn.primary').click();
          await page.locator('.modal-overlay').waitFor({state:'detached'});
          const help = page.locator('.caption-menu > button').last();
          await help.hover();
          await page.getByRole('menuitem',{name:'快捷键'}).click();
          const shortcuts = page.getByRole('dialog',{name:'快捷键'});
          const searchKeys = shortcuts.getByRole('searchbox');
          await searchKeys.waitFor();
          await page.waitForFunction(() => document.activeElement?.matches('.shortcut-filter input'));
          assert((await shortcuts.locator('.shortcut-row:visible').count()) >= 50);
          assert((await page.locator('.shortcut-dialog').boundingBox())!.y >= caption.y + caption.height);
          if (dir) await page.screenshot({path:path.join(dir,'shortcuts-zh.png'),animations:'disabled'});
          await shortcuts.getByRole('button',{name:'终端',exact:true}).click();
          assert.equal(await shortcuts.locator('section:visible').count(),1);
          await shortcuts.getByText('复制选中的终端文本').waitFor();
          await shortcuts.getByText('未选中文本时中断前台命令').waitFor();
          await page.keyboard.press('Control+f');
          assert(await searchKeys.evaluate(el => document.activeElement === el));
          await searchKeys.fill(await page.evaluate(()=>/Mac/.test(navigator.platform)) ? 'Shift+Cmd+P' : 'Control + Shift + P');
          assert.equal(await shortcuts.locator('.shortcut-row:visible').count(),1);
          await shortcuts.getByText('查找命令').waitFor();
          await searchKeys.fill('没有这个操作');
          await shortcuts.getByText('没有匹配的快捷键').waitFor();
          await searchKeys.fill('定义');
          await shortcuts.locator('kbd:visible').filter({ hasText: 'F12' }).waitFor();
          await shortcuts.getByRole('button',{name:'全部快捷键'}).click();
          assert.equal(await searchKeys.inputValue(),'');
          assert((await shortcuts.locator('section:visible').count()) >= 9);
          await page.keyboard.press('Control+Backquote');
          assert.equal(await page.locator('.workspace-console').count(),0);
          await page.keyboard.press('Escape');
          await page.locator('.modal-overlay').waitFor({state:'detached'});
          assert(await help.evaluate(el=>el===document.activeElement));
          console.log('PASS keyboard shortcuts, category, search by key or action, focus and title bar clearance');
          await page.locator('.caption-menu > button').first().hover();
          if (dir) await page.screenshot({path:path.join(dir,'file-menu.png')});
          await page.getByRole('menuitem',{name:/查找文件|Find file/}).click();
          await page.locator('.workspace-quick').waitFor();
          await page.keyboard.press('Escape');
          const input = page.locator('#chat-input');
          const edit = page.locator('.caption-menu > button').filter({hasText:'编辑'});
          const command = async (name:string) => {
            await edit.click();
            await page.getByRole('menuitem',{name:new RegExp('^'+name)}).click();
            assert(await input.evaluate(el=>document.activeElement === el));
          };
          await input.click();
          await page.keyboard.insertText('测试选区');
          await edit.hover();
          assert(await page.getByRole('menuitem',{name:/^删除/}).isDisabled());
          await page.keyboard.press('Escape');
          await page.keyboard.press('Shift+ArrowLeft');
          await page.keyboard.press('Shift+ArrowLeft');
          if (dir) {
            await edit.hover();
            await page.screenshot({path:path.join(dir,'edit-menu.png')});
          }
          await command('复制');
          assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'选区');
          await command('删除');
          assert.equal(await input.inputValue(),'测试');
          await command('撤销');
          assert.equal(await input.inputValue(),'测试选区');
          await command('重做');
          assert.equal(await input.inputValue(),'测试');
          await command('粘贴');
          await page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('#chat-input')?.value==='测试选区');
          await command('全选');
          await command('剪切');
          assert.equal(await input.inputValue(),'');
          assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'测试选区');
          console.log('PASS title bar, sidebar, file menu, edit menu, selection, undo/redo, clipboard and about version');
        }
        if (dir) await page.screenshot({path:path.join(dir,'collapsed-'+width+'.png')});
        await expand.click();
        await dock.locator('[data-tool=execution]').waitFor();
        assert.equal(await dock.getAttribute('data-active'),'execution');
        assert.equal(await expand.isVisible(), false);
        const openCorner = (await collapse.boundingBox())!;
        if (dir) await page.screenshot({path:path.join(dir,'expanded-'+width+'.png')});
        const dx = (openCorner.x + openCorner.width / 2) - (corner.x + corner.width / 2);
        const dy = (openCorner.y + openCorner.height / 2) - (corner.y + corner.height / 2);
        assert(Math.abs(dx) <= 1 && Math.abs(dy) <= 1, JSON.stringify({corner,openCorner}));
        await collapse.click();
        await expand.waitFor();
        const summary = page.locator('.workspace-summary:visible');
        if (width === 1280) await page.locator('#pet-canvas').dblclick();
        else await page.locator('.chat-main .summary-toggle').press('Enter');
        await summary.waitFor();
        await summary.locator('.summary-toggle').press('Escape');
        await page.locator('.chat-main .summary-toggle:focus').waitFor();
        await page.keyboard.press('Enter');
        await summary.waitFor();
        assert.equal(await dock.isVisible(), false);
        assert.equal(await summary.locator('.summary-section').count(), 3);
        assert.equal(await page.locator('.etl-wb-desc').count(), 0);
        sendMode!({type:'step',step:{type:'context_usage',totalTokenUsage:{effectiveUsed:34780,contextWindow:128000},totalToolCalls:17}});
        await summary.locator('#etl-foot-tool b').filter({hasText:'17'}).waitFor();
        assert.match(await summary.locator('.summary-context').innerText(), /27.2%/);
        sendMode!({type:'agent_update',agent:{agentId:'price',type:'explore',description:'检查价格计算',status:'running'}});
        await summary.locator('.summary-agent[data-state=running]').waitFor();
        await summary.locator('.summary-checkpoint').first().waitFor();
        assert.equal(await summary.locator('.summary-file').count(), 2);
        assert.equal(await summary.locator('#etl-foot-files b').innerText(), '2');
        assert.equal(await summary.locator('.summary-checkpoint .summary-name').first().innerText(), '补充边界测试');
        if (dir) {
          await summary.evaluate(async el => {
            await Promise.allSettled(el.parentElement!.getAnimations().map(animation => animation.finished));
          });
          await page.screenshot({path:path.join(dir, 'summary-' + width + '.png')});
        }
        await summary.locator('.summary-agent').click();
        await page.locator('.agent-drawer__minimize').click();
        await summary.locator('.summary-agent').focus();
        sendMode!({type:'agent_update',agent:{agentId:'price',type:'explore',description:'检查价格计算',status:'completed'}});
        await summary.locator('.summary-agent[data-state=completed]').waitFor();
        assert(await summary.locator('.summary-agent').evaluate(e=>e===document.activeElement));
        if (width === 1280) {
          const chat = page.locator('#chat-input');
          const savedDraft = await chat.inputValue();
          sendMode!({type:'agent_update',agent:{agentId:'worker-2',type:'general',description:'处理价格冲突',
            status:'failed',worktreeState:'retained',worktreeRoot:'isolated',worktreeConflicts:['src/index.ts']}});
          await summary.locator('.summary-agent[data-state=failed]').click();
          await page.locator('.agent-drawer .agent-card__file-path').filter({hasText:'src/index.ts'}).waitFor();
          await page.locator('.agent-drawer').getByRole('button',{name:/拟定续跑请求|Draft retry/}).click();
          assert((await chat.inputValue()).startsWith(savedDraft));
          assert((await chat.inputValue()).includes('resume_agent_id=worker-2'));
          await chat.fill(savedDraft);
        }
        await summary.locator('.summary-section-toggle').first().click();
        assert.equal(await summary.locator('.summary-file').first().isVisible(),false);
        await summary.locator('.summary-section-toggle').first().click();
        await summary.locator('.workspace-expand').click();
        await dock.waitFor();
        assert.equal(await dock.getAttribute('data-active'),'execution');
        assert.equal(await dock.locator('.preview-tab').count(),1);
        await dock.locator('.workspace-tools .summary-toggle').click();
        await summary.waitFor();
        await summary.locator('.summary-checkpoint .summary-row').first().click();
        await dock.locator('.etl-chapter-node.is-selected[data-message-id="step-2"]').waitFor();
        if (width === 1280) {
          earlierCheckpoints = 32;
          await dock.locator('.workspace-tools .summary-toggle').click();
          const more = summary.locator('.summary-more');
          await more.click();
          await more.click();
          await summary.locator('.summary-checkpoint .summary-row').last().click();
          await dock.locator('.etl-chapter-node.is-selected[data-message-id="earlier-0"]').waitFor();
          assert.equal(await dock.locator('.etl-chapter-node').count(), 31);
          await dock.locator('.etl-chapter-gap').waitFor();
          await dock.locator('#etl-chapter-load-more').press('Tab');
          assert.equal(await dock.locator('.etl-chapter-node').count(), 31);
          await dock.locator('#etl-chapter-load-more').press('Enter');
          await dock.locator('.etl-chapter-gap').waitFor({ state: 'detached' });
          await dock.locator('.etl-chapter-node.is-selected[data-message-id="earlier-0"]').waitFor();
          earlierCheckpoints = 0;
        }
        for (const [id, kind] of [['tool','tools'], ['files','files']]) {
          await dock.locator('.workspace-tools .summary-toggle').click();
          await summary.locator('#etl-foot-' + id).click();
          await dock.locator('#etl-snapshot-files[data-dock-kind="' + kind + '"]').waitFor();
          await dock.locator('#etl-files-sheet-close').click();
        }
        assert.equal(await dock.locator('.preview-tab').count(),1);
        assert.equal(await dock.locator('.workspace-strip').isVisible(),false);
        await dock.locator('.workspace-tools .summary-toggle').click();
        await summary.locator('.summary-context').click();
        await dock.locator('.workspace-context .ir-context h2').filter({hasText:'336 tokens'}).waitFor();
        assert.equal(await dock.getAttribute('data-active'), 'context');
        assert.equal(await dock.locator('.workspace-context .ir-tabs').count(), 0);
        await closeActiveTab(page);
        await dock.locator('.workspace-execution:visible').waitFor();
        await closeActiveTab(page);
        await dock.waitFor({state:'detached'});
        await page.locator('.chat-main .summary-toggle').click();
        await summary.locator('.summary-shortcuts button').last().click();
        await dock.locator('.preview-address input').waitFor();
        await dock.locator('.workspace-inline-tabs .preview-icon').last().click();
        await dock.waitFor({state:'detached'});
        console.log('PASS',width,'top-right workspace toggle, execution tab and return to chat');
        if (width === 1280) {
          const pet = page.locator('#pet-canvas');
          await pet.waitFor();
          const box = (await pet.boundingBox())!;
          const x = box.x+box.width/2, y = box.y+box.height/2;
          harness!('planning');
          await page.locator('#pet-canvas[data-action=planning]').waitFor();
          await page.mouse.move(x,y);
          await page.mouse.down();
          await page.mouse.move(x-130,y-70,{steps:6});
          await page.locator('#pet-canvas[data-action=walk][data-facing=left]').waitFor();
          harness!('executing');
          await page.locator('#agent-status-bar[data-state=executing]').waitFor();
          await page.mouse.move(x-60,y-90,{steps:4});
          await page.locator('#pet-canvas[data-action=walk][data-facing=right]').waitFor();
          await page.mouse.up();
          await page.locator('#pet-canvas[data-action=executing]').waitFor();
          await page.locator('#chat-input').fill('草稿');
          assert.equal(await pet.getAttribute('data-action'),'executing');
          await page.locator('#chat-input').fill('');
          await pet.press('Home');
          assert.equal(await page.locator('.session-pet-indicator--placed').count(),0);
          harness!('idle');
          await page.locator('#pet-canvas[data-action=rest]').waitFor();
          console.log('PASS',width,'pixel character, drag direction, live harness updates and position reset');
        }
        await page.locator('.ice-recent:visible button').first().filter({hasText:'运行集成测试'}).waitFor();
        const home = page.locator('.chat-welcome-inner:visible').first();
        assert.equal(await home.locator('h1').innerText(), 'checkout');
        assert.equal(await home.locator('.ice-recent button').count(), 2);
        assert((await home.locator('.ice-recent').innerText()).includes('核对结算结果'));
        await home.locator('[data-home-search]').click();
        await page.locator('.workspace-quick input').waitFor();
        await page.keyboard.press('Escape');
        await page.locator('.workspace-quick').waitFor({state:'detached'});
        assert.equal(overviews,1);
        if (dir) await page.screenshot({path:path.join(dir,'project-'+width+'.png')});
        await project.click();
        await page.locator('.workspace-review .ir-branch').filter({hasText:'fix/validation'}).waitFor();
        assert.equal(await page.locator('dialog.ice-review').count(),0);
        await closeActiveTab(page);
        await page.locator('.workspace-review').waitFor({state:'detached'});
        const address = dock.locator('.preview-address input');
        await page.locator('.ice-start-actions:visible [data-app-preview]').first().click();
        await address.fill('127.0.0.1:52123');
        await address.press('Enter');
        await dock.frameLocator('iframe').getByText('Local module loaded').waitFor();
        await dock.locator('.workspace-tools .summary-toggle').click();
        await summary.locator('.workspace-expand').click();
        assert.equal(await dock.getAttribute('data-active'),'preview');
        await dock.frameLocator('iframe').getByText('Local module loaded').waitFor();
        await dock.locator('.workspace-tools .summary-toggle').click();
        await summary.locator('.summary-file[title="src/index.ts"]').click();
        await dock.locator('.workspace-source').waitFor();
        await dock.locator('.workspace-source:visible [data-line="2"]').click();
        await dock.locator('.workspace-source:visible').press('Shift+F12');
        const links = dock.locator('.workspace-links:visible');
        await links.getByText('useValue()').waitFor();
        const linkFilter = links.locator('input');
        await linkFilter.fill('helper3');
        await linkFilter.press('ArrowDown');
        assert.equal(await links.locator('button:focus code').innerText(),'helper3');
        await page.keyboard.press('Escape');
        await dock.locator('.workspace-source:visible:focus').waitFor();
        await page.keyboard.press('Shift+F12');
        await links.getByText('useValue()').waitFor();
        await links.locator('[data-relation="callers"]').click();
        await links.getByText('calculate').waitFor();
        await links.locator('[data-relation="callers"]').press('ArrowDown');
        assert.equal(await links.locator('button:focus code').innerText(),'calculate');
        await page.keyboard.press('Enter');
        await dock.locator('.workspace-source:visible [data-line="1"].is-current').waitFor();
        assert.equal(await dock.locator('.workspace-source:visible [data-line="1"] mark').innerText(),'one');
        assert.equal(await links.count(), 0);
        await dock.locator('.preview-tab:has([aria-selected=true]) .preview-icon').click();
        await dock.frameLocator('iframe').getByText('Local module loaded').waitFor();
        assert.equal(await page.locator('dialog.ice-review').count(), 0);
        if (width === 1280) {
          const before = (await dock.boundingBox())!;
          const composer = page.locator('#chat-input');
          const bounds = (await composer.boundingBox())!;
          assert(bounds.x + bounds.width <= before.x);
          await composer.fill('保留输入');
          await dock.getByRole('separator').press('ArrowLeft');
          assert.equal((await dock.boundingBox())!.width, before.width + 24);
          await collapse.click();
          await dock.waitFor({state:'hidden'});
          assert.equal(await composer.inputValue(),'保留输入');
          await expand.click();
          await dock.waitFor();
          // Use the installed Markdown renderer, including in the production bundle.
          await page.locator('#chat-messages').evaluate(messages => {
            const reply = document.createElement('div');
            reply.id = 'references';
            reply.innerHTML = (window as any).ChatMarkdown.render(
              '[Order preview](http://127.0.0.1:52123/orders) 参考素材 docs.example.org/guide，' +
              '[更多](https://docs.example.org/guide?mode=full#examples)。');
            messages.append(reply);
          });
          const guide = page.getByRole('link',{name:'docs.example.org/guide'});
          const doc = dock.frameLocator('iframe:visible');
          await collapse.click();
          await guide.click();
          await doc.getByText('Documentation').waitFor();
          await doc.getByLabel('draft').fill('keep this');
          assert.equal(await dock.locator('iframe:visible').getAttribute('referrerpolicy'),'no-referrer');
          assert.equal(await dock.locator('iframe:visible').getAttribute('sandbox'),'allow-scripts allow-forms');
          await page.getByRole('link',{name:'更多',exact:true}).click();
          await dock.locator('iframe[src*="mode=full"]:visible').waitFor();
          await doc.getByText('Documentation').waitFor();
          assert.equal(await dock.locator('.preview-address input:visible').inputValue(),'https://docs.example.org/guide?mode=full#examples');
          assert.equal(await dock.locator('a[data-open-external]:visible').getAttribute('href'),'https://docs.example.org/guide?mode=full#examples');
          assert.equal(await doc.getByLabel('draft').inputValue(),'');
          await guide.press('Enter');
          await dock.locator('iframe[src$="/guide"]:visible').waitFor();
          assert.equal(await doc.getByLabel('draft').inputValue(),'keep this');
          assert.equal(await dock.getByRole('tab').count(),3);
          assert.equal(await composer.inputValue(),'保留输入');
          assert.equal(page.context().pages().length,1);
          await dock.getByRole('tab').last().press('Delete');
          await dock.getByRole('tab').last().press('Delete');
          const local = page.getByRole('link',{name:'Order preview'});
          await local.click();
          await local.click();
          assert.equal(await dock.getByRole('tab').count(), 2);
          assert.equal(await dock.locator('[aria-selected=true]').textContent(),'orders · 52123');
          await dock.getByRole('button',{name:/插入对话|Insert preview/}).click();
          assert.equal(await composer.inputValue(), '保留输入 http://127.0.0.1:52123/orders ');
          await page.locator('#references').evaluate(el=>el.remove());
          await dock.getByRole('tab').last().press('Delete');
        } else {
          assert.equal((await dock.boundingBox())!.width, width);
        }
        await dock.getByRole('button',{name:/关闭标签页|Close tab/}).click();
        await dock.waitFor({state:'detached'});
        if (width === 1280) assert.equal(await page.evaluate(() => (window as any).notifyBound),true);
        await page.locator('.ice-start-actions:visible [data-workspace-tool=files]').first().click();
        await dock.locator('.workspace-file').first().click();
        if (width === 1280) {
          const source = dock.locator('.workspace-source.is-virtual:visible');
          await source.waitFor();
          const search = dock.locator('.workspace-search:visible');
          assert.equal(await search.count(),0);
          await source.locator('[data-line="3"] .workspace-fold').click();
          await source.locator('[data-line="3"].is-folded').waitFor();
          await dock.locator('.workspace-page:visible .workspace-bar').getByRole('button', { name: /在文件中查找|Find in file/ }).click();
          await search.fill('row 5000');
          await source.locator('[data-line="5000"] mark').waitFor();
          await search.fill('row 9999');
          await source.locator('[data-line="9999"] mark').waitFor();
          const visibleRows = await source.locator('[data-line]').count();
          assert(visibleRows < 120);
          const edge = (await dock.locator('.preview-divider').boundingBox())!;
          const x = edge.x + edge.width / 2;
          const y = edge.y + edge.height / 2;
          await page.mouse.move(x,y);
          await page.mouse.down();
          await page.mouse.move(x - 110,y,{steps:24});
          await page.mouse.move(x + 85,y,{steps:24});
          await page.mouse.up();
          await source.locator('[data-line="9999"] mark').waitFor();
          assert((await dock.locator('.preview-divider').boundingBox())!.x > x + 50);
          await search.fill('one');
          await source.locator('[data-line="1"] mark').waitFor();
          await search.press('Escape');
          await search.waitFor({state:'hidden'});
          // Revealing a match inside the folded body expands it. Fold it again
          // before checking that maximize/restore preserve the editor state.
          await source.locator('[data-line="3"] .workspace-fold').click();
          await source.locator('[data-line="3"].is-folded').waitFor();
          await dock.locator('.preview-divider').dblclick();
          const split = (await dock.boundingBox())!;
          await dock.locator('.workspace-maximize').click();
          assert.equal((await dock.boundingBox())!.width,width);
          assert.equal((await dock.boundingBox())!.y,split.y);
          const explorer = dock.locator('.workspace-explorer');
          await explorer.locator('.workspace-file[aria-current=true]').waitFor();
          await explorer.locator('[data-folder]').press('ArrowRight');
          await explorer.locator('.workspace-file[title="src/index.ts"]').waitFor();
          await explorer.locator('.workspace-breadcrumbs button').first().click();
          await explorer.locator('[data-folder]').waitFor();
          await source.locator('[data-line="3"].is-folded').waitFor();
          await dock.locator('.workspace-maximize').focus();
          await page.keyboard.press('Escape');
          assert.equal((await dock.boundingBox())!.width,split.width);
          assert.equal(await explorer.count(),0);
          await source.locator('[data-line="3"].is-folded').waitFor();
          console.log('PASS 10000-line file search and resize, mounted rows',visibleRows);
        }
        await dock.locator('[data-line="2"]').click();
        await dock.locator('[data-tool=terminal]').click();
        if (width === 1280) {
          const row = dock.locator('.xterm-rows > div').filter({hasText:'http://'}).first();
          const point = await row.evaluate(el => {
            const text = document.createTreeWalker(el,NodeFilter.SHOW_TEXT);
            for (let n=text.nextNode();n;n=text.nextNode()) {
              const i = n.textContent?.indexOf('http://') ?? -1;
              if (i < 0) continue;
              const range = new Range();
              range.setStart(n, i);
              range.setEnd(n,i+4);
              const r = range.getBoundingClientRect();
              return {x:r.x+r.width/2,y:r.y+r.height/2};
            }
            throw new Error('Missing terminal URL');
          });
          await page.mouse.move(point.x,point.y);
          await page.mouse.click(point.x,point.y);
          await dock.frameLocator('iframe').getByText('Local module loaded').waitFor();
          await dock.locator('[data-tool=terminal]').click();
        }
        await dock.locator('.workspace-open-app').click();
        await dock.frameLocator('iframe').getByText('Local module loaded').waitFor();
        const allTabs = dock.locator('.preview-tabs [role=tab]');
        assert.equal(await allTabs.count(),4);
        assert.equal(await dock.locator('.workspace-strip').isVisible(),false);
        await dock.locator('[data-tool=files]').click();
        await dock.getByRole('tab',{name:'index.ts',selected:true}).waitFor();
        assert.equal(await dock.locator('.workspace-source .is-current').textContent(), 'two');
        await dock.locator('[data-tool=files]').click();
        await dock.locator('.workspace-file').first().click();
        assert.equal(await allTabs.count(),4);
        const tool = (name:string) => dock.locator('[data-tool="'+name+'"]');
        await tool('terminal').click();
        await tool('preview').click();
        assert.equal(await allTabs.count(),4);
        await tool('review').click();
        await dock.locator('.ir-file').first().click();
        await dock.getByRole('button',{name:/下一个改动文件|Next changed file/}).click();
        await dock.locator('.ir-toolbar strong').filter({hasText:'src/index.ts'}).waitFor();
        if (width === 1280) {
          await dock.locator('.ir-add .ir-comment').first().click();
          const ref = page.locator('.workspace-ref').filter({hasText:'src/index.ts:2'});
          await ref.locator('.workspace-ref-label').click();
          assert.match(await page.locator('#workspace-ref-bar pre').innerText(),/> two/);
          await ref.getByRole('button',{name:/移除引用|Remove reference/}).click();
          assert.equal(await page.locator('#chat-input').inputValue(),'保留输入 http://127.0.0.1:52123/orders ');
        }
        assert.equal(await dock.locator('.ir-meta').isVisible(),false);
        await dock.locator('.ir-toggle-meta').click();
        await dock.locator('.ir-meta').waitFor();
        await page.keyboard.press('Escape');
        const filter = dock.locator('.ir-filter');
        await filter.fill('src/');
        await filter.press('Enter');
        await dock.locator('.ir-open-line').filter({hasText:'2'}).click();
        const source = dock.locator('.workspace-page:visible');
        await source.locator('.is-current[data-line="2"]').waitFor();
        assert.equal(await dock.getByRole('tab',{name:'src/index.ts',exact:true}).count(),1);
        await page.keyboard.press('Control+f');
        await page.keyboard.insertText('o');
        await source.locator('mark').waitFor();
        await page.keyboard.press('Shift+Enter');
        assert.equal(await source.locator('.is-current').textContent(),'two');
        await page.keyboard.press('Escape');
        assert.equal(await source.locator('.workspace-search').inputValue(),'');
        assert.equal(await source.getByRole('searchbox').count(),0);
        const picker = dock.locator('.workspace-tab-picker');
        const choices = dock.locator('.workspace-tab-results');
        if (width === 1280) {
          await picker.click();
          const input = dock.locator('.workspace-tab-menu input');
          await input.fill('index.ts src');
          assert.equal(await choices.locator('.workspace-tab-choice').count(),1);
          await input.press('Enter');
          await dock.getByRole('tab',{name:'src/index.ts',exact:true,selected:true}).waitFor();
        }
        if (width === 390) {
          await picker.click();
          await choices.getByRole('button',{name:'index.ts',exact:true}).click();
          assert.equal(await dock.locator('[role="tab"][aria-selected="true"]').textContent(),'index.ts');
          await tool('review').click();
          await picker.click();
          await choices.getByRole('button',{name:'src/index.ts',exact:true}).click();
        }
        await dock.getByRole('tab',{name:'src/index.ts',exact:true}).press('Delete');
        await dock.locator('.ir-detail:visible').waitFor();
        await tool('execution').click();
        await dock.locator('.etl-workbench').waitFor().catch(async error => {
          console.log('Execution panel', await dock.locator('.workspace-page:visible').innerText(), errors);
          throw error;
        });
        await dock.locator('[data-flow-tab=scene]').click();
        await tool('review').click();
        await tool('execution').click();
        await dock.locator('[data-flow-tab=scene].is-active').waitFor();
        assert.equal(await page.locator('#etl-chapter-timeline').count(), 1);
        const quick = page.locator('.workspace-quick');
        if (width === 1280) await page.locator('#chat-input').focus();
        await page.keyboard.press('Control+p');
        await quick.locator('input').fill('index.ts:1');
        await quick.locator('input').press('Enter');
        await dock.getByRole('tab',{name:'index.ts',exact:true,selected:true}).waitFor();
        await dock.locator('.workspace-page:visible .is-current[data-line="1"]').waitFor();
        await page.keyboard.press('Control+f');
        await dock.locator('.workspace-page:visible .workspace-search:focus').waitFor();
        await page.keyboard.press('Control+Shift+p');
        await quick.locator('input').fill('terminal');
        await quick.locator('input').press('Enter');
        await dock.locator('.workspace-console:visible').waitFor();
        await tool('files').click();
        await dock.getByRole('tab',{name:'index.ts',exact:true,selected:true}).waitFor();
        await dock.locator('.workspace-page:visible [data-line="2"]').click();
        await dock.getByRole('button',{name:/引用文件或选中的代码|Attach file or selected code/}).click();
        await page.locator('.workspace-ref-label').filter({hasText:'index.ts:2'}).waitFor();
        await page.getByRole('button',{name:/移除引用|Remove reference/}).click();
        assert.equal(await page.locator('.workspace-ref').count(),0);
        if (!await dock.isVisible()) await expand.click();
        if (width === 1280) {
          // Reproduce the foreground Electron sequence at the minimum split width.
          const divider = dock.getByRole('separator');
          for (let i = 0; i < 14; i++) await divider.press('ArrowRight');
          assert.equal((await dock.boundingBox())!.width, 332);
          await picker.waitFor();
          const tabs = dock.locator('.preview-tabs [role=tab]');
          const selected = dock.locator('.preview-tabs [role=tab][aria-selected=true]');
          const sequence = [
            'review', 'preview', 'terminal', 'files', 'review', 'files',
            'terminal', 'preview', 'files', 'terminal', 'files',
          ];
          for (let round = 0; round < 3; round++) {
            for (const name of sequence) {
              await tool(name).click();
              assert.equal(await tool(name).getAttribute('aria-pressed'), 'true');
              assert.equal(await dock.locator('.workspace-nav [aria-pressed=true]').count(),1);
              assert.equal(await selected.count(), 1);
              assert(await tool(name).evaluate(button => {
                const { x, y, width, height } = button.getBoundingClientRect();
                return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
              }), 'Workspace must still receive pointer events after opening ' + name);
            }
          }
          assert.equal(await choices.locator('button').count(), 0);
          await picker.click();
          assert.equal(await choices.locator('[aria-current=true]').getAttribute('aria-label'),await selected.textContent());
          assert.equal(await choices.locator('.workspace-tab-choice').count(), await tabs.count());
          await page.keyboard.press('Escape');
          assert(await picker.evaluate(button=>document.activeElement === button));
          await tool('preview').click();
          assert.equal(await choices.locator('button').count(),0);
          await picker.click();
          const input = dock.locator('.workspace-tab-menu input');
          await input.fill('index.ts');
          await input.press('Enter');
          assert.equal(await selected.textContent(),'index.ts');
          await page.locator('#chat-input').focus();
          await page.keyboard.press('Control+Shift+k');
          await input.waitFor();
          await input.press('Escape');
          assert(await page.locator('#chat-input').evaluate(el=>document.activeElement === el));
          await page.keyboard.press('Control+Shift+k');
          await input.press('Enter');
          assert.equal(await tool('preview').getAttribute('aria-pressed'),'true');
          await picker.click();
          await input.fill('index.ts');
          await input.press('Enter');
          assert.equal(await selected.textContent(),'index.ts');
          console.log('PASS open tab keyboard switch, path tokens and focus return');
          console.log('PASS desktop rapid tab switching and on-demand overflow picker');
        }
        console.log('PASS',width,'live panel reuse, command search, removable context');
        console.log('PASS',width,'workspace reuse, filtered review, source navigation, keyboard search and tab history');
        await dock.getByRole('button',{name:/收起工作区|Hide workspace/}).click();
        await dock.waitFor({state:'hidden'});
        if (width === 1280) {
          const draft = page.locator('#chat-input');
          const savedDraft = await draft.inputValue();
          const count = await dock.locator('.preview-tab').count();
          await page.setViewportSize({width:390,height:844});
          assert.equal(await page.locator('.narrow-session-toggle').isVisible(), false);
          await page.locator('.caption-sidebar').click();
          await page.locator('.chat-session-sidebar.is-narrow-open').waitFor();
          assert.equal((await page.locator('.chat-session-sidebar').boundingBox())!.y, (await page.locator('.window-caption').boundingBox())!.height);
          await page.keyboard.press('Control+b');
          await page.locator('.chat-session-sidebar').waitFor({state:'hidden'});
          await page.keyboard.press('Control+b');
          await page.locator('.chat-session-sidebar.is-narrow-open').waitFor();
          await page.keyboard.press('Escape');
          await page.locator('.chat-session-sidebar').waitFor({state:'hidden'});
          assert((await draft.boundingBox())!.width > 230);
          await page.setViewportSize({width,height:844});
          await page.locator('.chat-session-sidebar').waitFor();
          assert.equal(await draft.inputValue(),savedDraft);
          assert.equal(await dock.locator('.preview-tab').count(),count);
          console.log('PASS desktop resize to 390 and back keeps draft and tabs');
          // Declining a confirmation creates a chat entry, so exercise it after
          // verifying the empty-session welcome screen.
          sendMode!({type:'confirm',confirmId:'mcp-ui',toolName:'mcp_input',
            args:{server:'lab',tool:'analyze',message:'Enable option?',details:[],field:'proceed'}});
          await page.locator('.modal-body').filter({hasText:'proceed = true'}).waitFor();
          assert(await page.locator('.modal-btn:not(.danger):focus').count() === 1);
          await page.keyboard.press('Enter');
          await page.locator('.modal-overlay').waitFor({state:'detached'});
          assert.deepEqual(answers,[false]);
          console.log('PASS MCP confirmation defaults to refusal');
          for (const approve of [false, true]) {
            const confirmId = 'receipt-ui-' + Number(approve);
            const operations = ['task:worker-one', 'mcp:service:update:unknown-123456789abc'];
            sendMode!({type:'confirm',confirmId,toolName:'recovery_receipt',args:{operations}});
            const dialog = page.locator('.modal-body').filter({hasText:operations[0]});
            await dialog.waitFor();
            assert((await dialog.innerText()).includes(operations[1]));
            assert.equal(await page.locator('.modal-btn:not(.danger):focus').count(), 1);
            if (approve) await page.locator('.modal-btn.danger').click();
            else await page.keyboard.press('Enter');
            await page.locator('.modal-overlay').waitFor({state:'detached'});
          }
          assert.deepEqual(receiptAnswers, [
            {id:'receipt-ui-0',approved:false}, {id:'receipt-ui-1',approved:true},
          ]);
          console.log('PASS interrupted operations require explicit confirmation for the matching request');
        }
      }
      assert.deepEqual(errors, []);
      if (dir) await page.screenshot({path:path.join(dir, 'startup-' + width + '.png')});
      if (production && demo) {
        const routes = width <= 768 ? ['mTasks','mSkills','mMemory','work'] : ['tasks','skills','memory','stats','chat'];
        for (const route of routes) {
          await page.evaluate(name => (window as any).AppRouter.navigate(name), route);
          await page.locator('[data-page-root="'+route+'"]:visible > *:visible').first().waitFor();
          assert.equal(await page.locator('body').getAttribute('data-page'),route);
        }
        if (width === 1280) {
          await page.locator('.caption-back').click();
          await page.locator('body[data-page="stats"]').waitFor();
          await page.locator('.caption-forward').click();
          await page.locator('body[data-page="chat"]').waitFor();
          await page.locator('.chat-sidebar-item').filter({hasText:'核对结算结果'}).first().click();
          await page.waitForFunction(() => (window as any).ChatSessionStore.getActiveSessionId() === 'recent');
          await page.locator('.caption-back').click();
          await page.waitForFunction(() => (window as any).ChatSessionStore.getActiveSessionId() === 'default');
          await page.locator('.caption-forward').click();
          await page.waitForFunction(() => (window as any).ChatSessionStore.getActiveSessionId() === 'recent');
          await page.locator('.caption-back').click();
          await page.waitForFunction(() => (window as any).ChatSessionStore.getActiveSessionId() === 'default');
          console.log('PASS back and forward on desktop');
          await page.locator('.chat-sidebar-nav-btn').filter({hasText:'知识库'}).first().click();
          await page.locator('body:not([data-page="chat"])').waitFor();
          await page.keyboard.press('Control+Backquote');
          await page.locator('body[data-page="chat"] .workspace-console textarea:focus').waitFor({state:'attached'});
          await page.keyboard.press('Control+Backquote');
          assert.equal(await page.locator('.workspace-console').count(),1);
          await page.locator('.caption-menu > button').first().click();
          await page.getByRole('menuitem',{name:/打开终端/}).click();
          await page.locator('.workspace-console textarea:focus').waitFor({state:'attached'});
          assert.equal(await page.locator('.workspace-console').count(),1);
          console.log('PASS terminal shortcut from knowledge, focus and reuse');
        }
        await page.reload();
        await page.locator('.ice-current-project:visible').first().waitFor();
        if (width === 1280) {
          const menus = page.locator('.caption-menu');
          await menus.first().hover();
          await page.getByRole('menuitem',{name:'设置'}).click();
          const general = page.locator('.config-tab[data-tab="general"]');
          await general.click();
          const petSwitch = page.getByRole('switch',{name:'显示宠物'});
          const track = page.locator('#settings-show-pet + .config-default-switch-track');
          const pet = page.locator('#agent-status-bar');
          assert(await petSwitch.isChecked());
          rejectPetChange = true;
          await track.click();
          await page.locator('#settings-show-pet:enabled:checked').waitFor({state:'attached'});
          assert.equal(rejectPetChange,false);
          await track.click();
          await page.locator('#settings-show-pet:enabled:not(:checked)').waitFor({state:'attached'});
          assert.equal(etlPrefs.showPet,false);
          await page.locator('.caption-back').click();
          await page.locator('body[data-page="chat"]').waitFor();
          await pet.locator('canvas').waitFor({state:'hidden'});
          await page.reload();
          await page.locator('.ice-current-project:visible').first().waitFor();
          harness!('executing');
          await page.locator('#agent-status-bar[data-state="executing"][hidden]').waitFor({state:'attached'});
          assert.equal(await pet.isVisible(),false);
          await menus.first().hover();
          await page.getByRole('menuitem',{name:'设置'}).click();
          await general.click();
          assert.equal(await petSwitch.isChecked(),false);
          await page.locator('label[for="settings-show-pet"]').click();
          await page.locator('#settings-show-pet:enabled:checked').waitFor({state:'attached'});
          assert.equal(etlPrefs.showPet,true);
          await page.locator('.caption-back').click();
          await pet.waitFor();
          await page.locator('#pet-canvas[data-action=executing]').waitFor();
          harness!('idle');
          await menus.first().hover();
          await page.getByRole('menuitem',{name:'设置'}).click();
          await general.click();
          console.log('PASS pet preference, save failure rollback, reload, hidden harness updates and re-enable');
          await page.locator('.settings-locale-option[data-locale="en"]').click();
          await page.locator('html[lang="en"] .caption-sidebar[aria-label*="sidebar"]').waitFor();
          await menus.first().hover();
          await page.getByRole('menuitem',{name:'Open project…'}).waitFor();
          assert.doesNotMatch(await menus.first().innerText(), /\p{Script=Han}/u);
          await menus.nth(1).getByRole('button',{name:'Edit'}).hover();
          await page.getByRole('menuitem',{name:/^Select all/}).waitFor();
          assert.doesNotMatch(await menus.nth(1).innerText(), /\p{Script=Han}/u);
          await menus.last().hover();
          await page.getByRole('menuitem',{name:'Keyboard shortcuts'}).click();
          const keysDialog = page.getByRole('dialog',{name:'Keyboard shortcuts'});
          await keysDialog.getByRole('searchbox',{name:'Search actions or keys'}).waitFor();
          assert.doesNotMatch(await keysDialog.innerText(), /\p{Script=Han}/u);
          if (dir) await page.screenshot({path:path.join(dir,'shortcuts-en.png'),animations:'disabled'});
          await page.setViewportSize({width:620,height:560});
          await keysDialog.getByRole('button',{name:'Files & review'}).click();
          await keysDialog.getByText('Go to symbol definition').waitFor();
          assert(await keysDialog.locator('.shortcut-categories, .shortcut-list')
            .evaluateAll(nodes=>nodes.every(el=>el.scrollWidth <= el.clientWidth + 1)));
          if (dir) await page.screenshot({path:path.join(dir,'shortcuts-narrow.png'),animations:'disabled'});
          await keysDialog.getByRole('button',{name:'Close'}).click();
          await page.locator('.modal-overlay').waitFor({state:'detached'});
          await page.setViewportSize({width,height:844});
          await menus.last().hover();
          await page.getByRole('menuitem',{name:'About iceCoder'}).click();
          await page.locator('.modal-body').filter({hasText:'Version 1.2.3-test'}).waitFor();
          await page.locator('.modal-btn.primary').filter({hasText:'Close'}).click();
          await page.locator('.modal-overlay').waitFor({state:'detached'});
          await general.click();
          assert(await page.getByRole('switch',{name:'Show pet'}).isChecked());
          await page.locator('.settings-locale-option[data-locale="zh"]').click();
          await page.locator('html[lang="zh-CN"] .caption-sidebar[aria-label*="左侧边栏"]').waitFor();
          await menus.last().hover();
          await page.getByRole('menuitem',{name:'关于 iceCoder'}).waitFor();
          const original = chatConnections;
          sendMode!({type:'pong',frameSeq:1});
          sendMode!({type:'pong',frameSeq:1});
          await page.waitForTimeout(1200);
          assert.equal(chatConnections,original,'duplicate frame interrupted a healthy connection');
          sendMode!({type:'pong',frameSeq:3});
          for (let i=0; i<60 && chatConnections===original; i++) await page.waitForTimeout(100);
          assert.equal(chatConnections,original+1,'a sequence gap must fetch a new live snapshot');
          console.log('PASS duplicate frame ignored, sequence gap reconnected');
          console.log('PASS settings language round trip zh → en → zh, caption, file menu and about dialog');
        }
        assert.deepEqual(errors,[]);
        console.log('PASS',width,'production navigation and reload');
      }
      await page.close();
      console.log('PASS',width,'SPA cold start');
    }
    for(const width of [1280,390]){
      const page=await browser.newPage({viewport:{width,height:860}});
      const errors:string[]=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.setDefaultTimeout(8000);
      let posts=0;
      let failNextRead = false;
      let reads = 0;
      await page.clock.install();
      const notes:string[]=[];
      const head='f'.repeat(40);
      const view:Delivery={
        repo:'fixture/demo',version:'review1',branch:'fix/validation',base:'main',baseHead:'b'.repeat(40),
        pr:null,head,pushed:head,dirty:false,verified:false,matchesHead:true,
        ci:{complete:true,state:'failure',details:[
          {name:'TypeScript',state:'success',summary:''},
          {name:'Integration tests',state:'failure',summary:'Expected 4 results, received 3',runId:412},
        ]},
        comments:[],
      };
      await page.route('**/*',async route=>{
        const req=route.request();
        const url=new URL(req.url());
        if(url.origin==='http://127.0.0.1:52123')return route.fulfill({contentType:'text/html',body:'<main>Local fixture</main><input aria-label="draft">'});
        if(url.origin==='https://github.com')return route.fulfill({contentType:'text/html',body:'<main>GitHub fixture</main>'});
        if(url.origin!==origin)return route.abort();
        if(url.pathname==='/workbench-test')return route.fulfill({contentType:'text/html',body:
          '<!doctype html><html lang="zh-CN" data-theme="'+(width>720?'dark':'light')+'" data-shell="'+(width>720?'desktop':'mobile')+'"><meta charset="utf-8"><link rel="stylesheet" href="/css/style.css"><textarea id="chat-input"></textarea>'+
          '<script type="module">import "/js/review-actions.ts";import {openReview} from "/js/review-panel.ts";window.review=openReview;window.sid="s1";window.ChatSessionStore={getActiveSessionId:()=>window.sid,onChange:f=>window.changed=f,offChange:()=>{}};openReview("delivery");</script>'});
        if(url.pathname==='/api/sessions/s2/agents/child/messages' && req.method()==='POST'){
          const payload=req.postDataJSON();
          assert.equal(req.headers()['x-ice-team'],'1');
          assert.equal(payload.text,'Recheck totals');
          notes.push(payload.messageId);
          return notes.length===1?route.fulfill({status:503,json:{}}):route.fulfill({json:{queued:true}});
        }
        if(url.pathname==='/api/sessions/s1/review'){
          if(req.method()==='POST'){
            const payload=req.postDataJSON();
            assert.equal(payload.action,'createDraft');
            assert.equal(payload.version,'review1');
            assert.equal(payload.confirm,true);
            assert.equal(payload.title,'Fix validation');
            assert.equal(req.headers()['x-ice-review'],'1');
            posts++;
            view.pr={number:15,draft:true,title:payload.title,url:'https://github.com/fixture/demo/pull/15',mergeability:'mergeable'};
            view.reviews={partial:false,decisions:[{author:'amy',state:'changes_requested',text:'Check receipts'}]};
            view.comments=[{path:'src/checkout.ts',line:43,text:'<img src=x> Check boundary cases.',current:true}];
            return route.fulfill({json:{number:15,head}});
          }
          if (url.searchParams.get('view') === 'delivery') {
            reads++;
            if (failNextRead) {
              failNextRead = false;
              return route.fulfill({status:503, json:{error:'CI temporarily unavailable'}});
            }
            return route.fulfill({json:view});
          }
          if (url.searchParams.has('path')) {
            return route.fulfill({json:{header:'diff --git',hunks:['@@ -1 +1 @@\n-a\n+b\n'],writable:true,partial:true,version:'v1'}});
          }
          return route.fulfill({json:{branch:view.branch,head,revision:'rev1',files:[
            {path:'src/components/button.ts',status:'M',staged:true},
            {path:'test/example.ts',status:'A',staged:false}
          ]}});
        }
        return route.continue();
      });
      await page.goto(origin+'/workbench-test');
      const panel=page.locator('.workspace-review');
      await panel.locator('.ir-delivery input').fill('Fix validation');
      await panel.locator('.ir-delivery textarea').fill('Rechecked totals');
      const reopen = async (tab: string) => {
        await closeActiveTab(page);
        await panel.waitFor({state:'detached'});
        await page.evaluate(t => (window as any).review(t), tab);
      };
      await reopen('delivery');
      assert.equal(await panel.locator('.ir-delivery input').inputValue(),'Fix validation');
      await panel.locator('.ir-ci-state button').click();
      const baseline = reads;
      const watch = await panel.locator('.ir-ci-state button').elementHandle();
      assert(watch, 'CI watch control should be mounted before the retry');
      failNextRead = true;
      await page.clock.fastForward(46_000);
      await panel.locator('.ir-feedback').filter({hasText:'CI temporarily unavailable'}).waitFor();
      assert.equal(await panel.locator('.ir-check').count(),2);
      await page.clock.fastForward(5500);
      await page.waitForFunction(() => document.querySelector('.ir-feedback')?.textContent === '');
      assert.equal(reads,baseline+2);
      assert(await watch.evaluate(el=>el.isConnected),'A successful unchanged CI poll should preserve controls');
      assert.equal(await panel.locator('.ir-delivery textarea').inputValue(),'Rechecked totals');
      await panel.locator('.ir-ci-state button').click();
      await panel.locator('.ir-tabs button').first().click();
      await panel.locator('.ir-commit textarea').fill('Improve button');
      await panel.locator('.ir-filter').fill('components');
      assert.equal(await panel.locator('.ir-file:visible').count(),1);
      await panel.locator('.ir-file:visible').click();
      await panel.locator('.ir-add').waitFor();
      assert(await panel.evaluate(e => e.scrollWidth <= e.clientWidth+1));
      if (dir) await page.screenshot({path:path.join(dir,'review-'+width+'.png')});
      if (width <= 720) {
        await panel.locator('.ir-back').click();
        await panel.locator('.ir-filter').waitFor();
      }
      await reopen('git');
      assert.equal(await panel.locator('.ir-commit textarea').inputValue(),'Improve button');
      await panel.locator('.ir-tabs').getByText('PR / CI').click();
      await panel.locator('.ir-delivery input').waitFor();
      assert.equal(posts,0);
      const publish=panel.getByRole('button',{name:/创建草稿 PR|Create draft PR/});
      page.once('dialog',d=>d.dismiss());
      await publish.click();
      assert.equal(posts,0);
      page.once('dialog',d=>d.accept());
      await publish.click();
      await panel.locator('.ir-delivery h2').filter({hasText:'#15'}).waitFor();
      assert.equal(posts,1);
      assert.equal(await panel.locator('.ir-delivery img').count(),0);
      assert.equal(await panel.locator('button.ir-delivery-location').count(),1);
      assert.match(await panel.locator('button.ir-delivery-location').innerText(),/checkout\.ts.*43/);
      const beforeFeedback = await page.locator('#chat-input').inputValue();
      assert.equal(await panel.locator('a.ir-run').getAttribute('href'),'https://github.com/fixture/demo/runs/412');
      const initialChecks = view.ci.details;
      view.ci.details = initialChecks.concat(Array.from({length:10},(_,i)=>({name:'lint '+i,state:'success',summary:''})));
      view.reviews!.decisions[0].text='Check receipts again';
      await panel.getByRole('button',{name:/带回对话|Investigate/}).click();
      await panel.getByText(/Check receipts again/).waitFor();
      assert.equal(await page.locator('#chat-input').inputValue(),beforeFeedback);
      assert.equal(await panel.locator('.ir-check:visible').count(),8);
      await panel.getByRole('button',{name:/查看更多检查|More checks/}).click();
      assert.equal(await panel.locator('.ir-check:visible').count(),12);
      await panel.getByRole('button',{name:/收起检查列表|Collapse checks/}).click();
      assert.equal(await panel.locator('.ir-check:visible').count(),8);
      view.ci.details = initialChecks;
      await panel.getByRole('button',{name:/带回对话|Investigate/}).click();
      await panel.locator('.ir-check').nth(2).waitFor({state:'detached'});
      await panel.getByRole('button',{name:/只看异常|Show issues only/}).click();
      assert.equal(await panel.locator('.ir-check:visible').count(),1);
      await panel.getByRole('button',{name:/显示全部检查|Show all checks/}).click();
      assert.equal(await panel.locator('.ir-check:visible').count(),2);
      assert(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      if(dir)await page.screenshot({path:path.join(dir,'delivery-'+width+'.png')});
      await panel.getByRole('button',{name:/带回对话|Investigate/}).click();
      // 交付面板会异步复核远端状态，完成后保留审查标签。
      await page.waitForFunction(() => (document.querySelector('#chat-input') as HTMLTextAreaElement).value.includes('boundary cases'));
      assert.equal(await panel.count(), 1);
      const draft=await page.locator('#chat-input').inputValue();
      assert(draft.includes('Check receipts again') && draft.includes('boundary cases') && draft.includes('Integration tests') && draft.includes(head));
      const follow = panel.locator('.ir-followup');
      // On a narrow screen the action returns to the composer. Reopen the
      // same review as a user would before checking the remote result.
      if (width === 390) {
        assert(await panel.isHidden());
        await page.evaluate(()=> (window as any).review('delivery'));
      }
      await follow.getByText(/Integration tests/).waitFor();
      if(dir)await page.screenshot({path:path.join(dir,'followup-'+width+'.png')});
      view.head = view.pushed = '1'.repeat(40);
      view.verified = true;
      view.reviews = {partial:false,decisions:[]};
      view.ci.state = 'success';
      const previousFailure = view.ci.details.pop()!;
      const recheck = follow.getByRole('button',{name:/复验远端|Recheck remote/});
      await recheck.click();
      await panel.locator('.ir-ci-state code').filter({hasText:'1111111111'}).waitFor();
      await follow.locator('[data-state=wait]').waitFor();
      view.ci.details.push({...previousFailure,state:'success'});
      view.verified = false;
      view.pr!.mergeability='conflict';
      await recheck.click();
      await panel.locator('.ir-ci-state [data-state=error]').filter({hasText:/合并冲突|Merge conflict/}).waitFor();
      await follow.locator('[data-state=wait]').waitFor();
      const analyze = panel.getByRole('button',{name:/冲突带回对话|Analyze conflict/});
      await analyze.click();
      const composer = page.locator('#chat-input');
      await page.waitForFunction(() => (document.querySelector('#chat-input') as HTMLTextAreaElement).value.includes('"baseHead"'));
      const conflictDraft = await composer.inputValue();
      assert(conflictDraft.startsWith(draft) && conflictDraft.includes(view.pushed) && conflictDraft.includes(view.baseHead));
      assert.match(conflictDraft.slice(draft.length), /只读分析|read-only/);
      assert(!conflictDraft.slice(draft.length).includes('boundary cases'));
      await composer.fill(draft);
      if (width === 390) await page.evaluate(()=> (window as any).review('delivery'));
      await analyze.waitFor();
      view.pr!.mergeability='checking';
      // Do not prepare a stale conflict prompt if the PR changed during the click.
      await analyze.click();
      await panel.locator('.ir-ci-state [data-state=wait]').filter({hasText:/正在检查合并|checking for merge/}).waitFor();
      view.pr!.mergeability='mergeable';
      view.verified = true;
      await recheck.click();
      await follow.locator('[data-state=ok]').waitFor();
      assert.equal(posts,1);
      assert.equal(await page.locator('#chat-input').inputValue(),draft);
      for (const target of ['a.ir-run', '.ir-delivery a:not(.ir-run)']) {
        const link = panel.locator(target).first();
        const href = await link.getAttribute('href');
        await link.click();
        await page.frameLocator('.workspace-dock iframe:visible').getByText('GitHub fixture').waitFor();
        assert.equal(await page.locator('.preview-address input:visible').inputValue(),href);
        assert.equal(page.context().pages().length,1);
        await closeActiveTab(page);
        await panel.waitFor();
      }
      await page.evaluate(()=> (window as any).review('preview'));
      const dock = page.locator('.app-preview');
      const input=dock.locator('.preview-address input:visible');
      await input.fill('https://account:password@remote.invalid');
      await input.press('Enter');
      await dock.getByRole('alert').waitFor();
      assert.equal(await dock.locator('iframe').count(),0);
      await input.fill('http://127.0.0.1:52123');
      await input.press('Enter');
      const loaded = dock.frameLocator('iframe:visible');
      await loaded.getByText('Local fixture').waitFor();
      await loaded.getByLabel('draft').fill('keep me');
      await dock.getByRole('button',{name:/390px/}).click();
      assert((await dock.locator('iframe').boundingBox())!.width<=390);
      await dock.getByRole('button',{name:/新建预览|New preview/}).click();
      await input.fill('127.0.0.1:52123/second');
      await input.press('Enter');
      await loaded.getByText('Local fixture').waitFor();
      assert.equal(await dock.locator('iframe').count(),2);
      assert.equal(await loaded.getByLabel('draft').inputValue(),'');
      await dock.getByRole('tab').first().click();
      assert.equal(await loaded.getByLabel('draft').inputValue(),'keep me');
      await dock.getByRole('button',{name:/收起工作区|Hide workspace/}).click();
      await dock.waitFor({state:'hidden'});
      await page.evaluate(async()=>{ const path='/js/workspace-dock.ts'; (await import(path)).openWorkspace('toggle'); });
      await dock.waitFor();
      assert.equal(await loaded.getByLabel('draft').inputValue(),'keep me');
      await dock.getByRole('tab').first().press('Delete');
      assert.equal(await dock.locator('iframe').count(),1);
      await page.evaluate(()=>{(window as any).sid='s2';(window as any).changed();});
      await dock.waitFor({state:'detached'});
      await page.evaluate(()=>{(window as any).sid='s1';(window as any).changed();});
      await dock.waitFor();
      await loaded.getByText('Local fixture').waitFor();
      assert.equal(await input.inputValue(),'http://127.0.0.1:52123/second');
      await page.evaluate(()=>{(window as any).sid='s2';(window as any).changed();});
      await dock.waitFor({state:'detached'});
      await page.evaluate(async()=>{
        const app=window as any;
        app.ChatSession={getActiveId:app.ChatSessionStore.getActiveSessionId};
        const path='/js/chat-agent-cards.ts';
        const {ChatAgentCards}=await import(path);
        const node=document.createElement('div');
        node.className='tool-action-row-block';
        node.dataset.toolCallId='call';
        document.body.append(node);
        ChatAgentCards.decorateTaskBlock(node,'call','inspect');
        ChatAgentCards.applyView({agentId:'child',parentToolCallId:'call',type:'general',description:'inspect',status:'running',rounds:1});
      });
      await page.locator('.agent-card__guide').click();
      const note=page.locator('.agent-card__compose input');
      await note.fill('Recheck totals');
      await note.press('Enter');
      await page.locator('.agent-card__receipt').filter({hasText:/未送达|Not delivered/}).waitFor();
      assert.equal(await note.inputValue(),'Recheck totals');
      await note.press('Enter');
      await page.locator('.agent-card__receipt').filter({hasText:/已排队|queued/}).waitFor();
      assert.equal(await note.inputValue(),'');
      assert.equal(notes.length,2);
      assert.equal(notes[0],notes[1]);
      assert.deepEqual(errors,[]);
      await page.close();
      console.log('PASS',width,'draft recovery, CI retry, filtered diff, confirmed PR, comments, preview, workspace change, agent steering retry');
    }
  }finally{ await browser.close(); }
}finally{ await app.close(); await production?.close(); }
