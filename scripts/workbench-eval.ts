/** Offline browser integration. GitHub endpoints are fixtures; no credentials, user data or live PRs. */
import { createServer, preview } from 'vite';
import path from 'node:path';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import type { Delivery } from '../src/types/github-delivery.js';

const dir=process.env.ICE_WORKBENCH_SCREENSHOTS;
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
      let sendMode: (data: object) => void;
      let overviews = 0;
      let earlierCheckpoints = 0;
      if (width === 1280) {
        // Electron's contextBridge freezes the exposed object.
        await page.addInitScript(() => {
          (window as any).iceDesktop = Object.freeze({
            windowMinimize() {},
            onTaskDoneNotifyClick() { (window as any).notifyBound = true; },
          });
        });
      }
      page.on('pageerror', e => errors.push(e.message));
      await page.routeWebSocket('**/*', ws => {
        if (new URL(ws.url()).pathname === '/api/workspace/terminal') {
          ws.send(JSON.stringify({ready:true,cwd:'D:/projects/checkout',shell:'test'}));
          ws.send(JSON.stringify({data:'Listening on http://127.0.0.1:52123/\r\n'}));
          return;
        }
        harness = state => ws.send(JSON.stringify({type:'harness_state',sessionId:'default',state}));
        sendMode = data => ws.send(JSON.stringify({sessionId:'default',idempotent:true,...data}));
        if (demo) ws.send(JSON.stringify({ type:'connected',activeSessionId:'default',features:{executionPlan:true},
          workspaceRoot:'D:/projects/checkout',defaultWorkDir:'D:/projects/checkout' }));
      });
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin === 'http://127.0.0.1:52123') {
          if (url.pathname === '/entry.js') return route.fulfill({contentType:'text/javascript',body:
            'localStorage.setItem("preview-demo","ok"); document.querySelector("main").textContent="Local module loaded";'});
          return route.fulfill({contentType:'text/html',body:'<main></main><script type="module" src="/entry.js"></script>'});
        }
        if (url.origin !== spaOrigin) return route.abort();
        if (url.pathname === '/api/workspace/search') return route.fulfill({json:{
          entries:[{relativePath:'index.ts', name:'index.ts',isDirectory:false}],
        }});
        if (url.pathname === '/api/workspace/browse') return route.fulfill({json:{
          workspaceRoot:'D:/projects/checkout', entries:[{name:'index.ts',path:'D:/projects/checkout/index.ts',isDirectory:false}],
        }});
        if (url.pathname === '/api/workspace/text') {
          assert(['index.ts', 'src/index.ts'].includes(route.request().postDataJSON().path));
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
        assert(startup.length > 0 && !startup.some(r=>/\/(tasks|knowledge|stats-page|review-panel)-/.test(r.url)));
        console.log('Startup JS',width,startup.reduce((sum,r)=>sum+r.size,0),'bytes');
      }
      if (demo) {
        const project = page.locator('.ice-current-project:visible').filter({hasText:'fix/validation'}).first();
        await project.waitFor();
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
          assert(corner.y >= caption.y + caption.height);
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
        sendMode!({type:'agent_update',agent:{agentId:'price',type:'explore',description:'检查价格计算',status:'completed'}});
        await summary.locator('.summary-agent[data-state=completed]').waitFor();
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
        await dock.locator('.preview-tab .preview-icon').click();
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
        await page.locator('.workspace-dock .preview-tab .preview-icon').click();
        await page.locator('.workspace-review').waitFor({state:'detached'});
        const address = dock.locator('input');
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
          // Simulate a rendered assistant link and verify that re-opening it reuses the same frame.
          await page.locator('#chat-messages').evaluate(messages => {
            const link = document.createElement('a');
            link.href = 'http://127.0.0.1:52123/orders';
            link.textContent = 'Order preview';
            messages.append(link);
          });
          const local = page.getByRole('link',{name:'Order preview'});
          await local.click();
          await local.click();
          assert.equal(await dock.getByRole('tab').count(), 2);
          assert.equal(await dock.locator('[aria-selected=true]').textContent(),'orders · 52123');
          await dock.getByRole('button',{name:/插入对话|Insert preview/}).click();
          assert.equal(await composer.inputValue(), '保留输入 http://127.0.0.1:52123/orders ');
          await local.evaluate(el=>el.remove());
          await dock.getByRole('tab').last().press('Delete');
        } else {
          assert.equal((await dock.boundingBox())!.width, width);
        }
        await dock.getByRole('button',{name:/关闭标签页|Close tab/}).click();
        await dock.waitFor({state:'detached'});
        if (width === 1280) assert.equal(await page.evaluate(() => (window as any).notifyBound),true);
        await page.locator('.ice-start-actions:visible [data-workspace-tool=files]').first().click();
        await dock.locator('.workspace-file').first().click();
        await dock.locator('[data-line="2"]').click();
        await dock.locator('[data-tool=terminal]').click();
        await dock.locator('.workspace-open-app').click();
        await dock.frameLocator('iframe').getByText('Local module loaded').waitFor();
        assert.equal(await dock.getByRole('tab').count(),4);
        await dock.getByRole('tab',{name:'index.ts'}).click();
        assert.equal(await dock.locator('.workspace-source .is-current').textContent(), 'two');
        await dock.locator('[data-tool=files]').click();
        await dock.locator('.workspace-file').first().click();
        assert.equal(await dock.getByRole('tab').count(),4);
        const tool = (name:string) => dock.locator('[data-tool="'+name+'"]');
        await tool('terminal').click();
        await tool('preview').click();
        assert.equal(await dock.getByRole('tab').count(),4);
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
        assert.equal(await source.getByRole('searchbox').inputValue(),'');
        const picker = dock.locator('.workspace-tab-picker select');
        if (width === 390) {
          await picker.waitFor();
          await picker.focus();
          await picker.selectOption({label:'index.ts'});
          assert.equal(await dock.locator('[role="tab"][aria-selected="true"]').textContent(),'index.ts');
          await tool('review').click();
          await dock.getByRole('tab',{name:'src/index.ts',exact:true}).click();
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
        await dock.getByRole('tab',{name:'index.ts',exact:true}).click();
        await dock.locator('.workspace-page:visible [data-line="2"]').click();
        await dock.getByRole('button',{name:/引用文件或选中的代码|Attach file or selected code/}).click();
        await page.locator('.workspace-ref-label').filter({hasText:'index.ts:2'}).waitFor();
        await page.getByRole('button',{name:/移除引用|Remove reference/}).click();
        assert.equal(await page.locator('.workspace-ref').count(),0);
        if (!await dock.isVisible()) await expand.click();
        if (width === 1280) {
          // Reproduce the foreground Electron sequence with an overflowing tab strip.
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
              assert.equal(await dock.getAttribute('data-active'), name);
              assert.equal(await selected.count(), 1);
              assert(await tool(name).evaluate(button => {
                const { x, y, width, height } = button.getBoundingClientRect();
                return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
              }), 'Workspace must still receive pointer events after opening ' + name);
            }
          }
          assert.equal(await picker.locator('option').count(), 0);
          await picker.focus();
          assert.equal(await picker.inputValue(), await selected.getAttribute('id'));
          const firstOption = await picker.locator('option').first().elementHandle();
          assert.equal(await picker.locator('option').count(), await tabs.count());
          await tool('preview').click();
          assert(await firstOption.evaluate(option => option.isConnected));
          await picker.focus();
          assert.equal(await picker.inputValue(), await selected.getAttribute('id'));
          await picker.selectOption({label:'index.ts'});
          assert.equal(await selected.textContent(),'index.ts');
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
          await page.locator('.narrow-session-toggle').click();
          await page.locator('.chat-session-sidebar.is-narrow-open').waitFor();
          await page.keyboard.press('Escape');
          await page.locator('.chat-session-sidebar').waitFor({state:'hidden'});
          assert((await draft.boundingBox())!.width > 230);
          await page.setViewportSize({width,height:844});
          await page.locator('.chat-session-sidebar').waitFor();
          assert.equal(await draft.inputValue(),savedDraft);
          assert.equal(await dock.locator('.preview-tab').count(),count);
          console.log('PASS desktop resize to 390 and back keeps draft and tabs');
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
        await page.reload();
        await page.locator('.ice-current-project:visible').first().waitFor();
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
          {name:'Integration tests',state:'failure',summary:'Expected 4 results, received 3'},
        ]},
        comments:[],
      };
      await page.route('**/*',async route=>{
        const req=route.request();
        const url=new URL(req.url());
        if(url.origin==='http://127.0.0.1:52123')return route.fulfill({contentType:'text/html',body:'<main>Local fixture</main><input aria-label="draft">'});
        if(url.origin!==origin)return route.abort();
        if(url.pathname==='/workbench-test')return route.fulfill({contentType:'text/html',body:
          '<!doctype html><html lang="zh-CN" data-theme="'+(width>720?'dark':'light')+'" data-shell="'+(width>720?'desktop':'mobile')+'"><meta charset="utf-8"><link rel="stylesheet" href="/css/style.css"><textarea id="chat-input"></textarea>'+
          '<script type="module">import {openReview} from "/js/review-panel.ts";window.review=openReview;window.sid="s1";window.ChatSessionStore={getActiveSessionId:()=>window.sid,onChange:f=>window.changed=f,offChange:()=>{}};openReview("delivery");</script>'});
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
            view.pr={number:15,draft:true,title:payload.title,url:'https://github.com/fixture/demo/pull/15'};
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
        await page.locator('.workspace-dock .preview-tab .preview-icon').click();
        await panel.waitFor({state:'detached'});
        await page.evaluate(t => (window as any).review(t), tab);
      };
      await reopen('delivery');
      assert.equal(await panel.locator('.ir-delivery input').inputValue(),'Fix validation');
      await panel.locator('.ir-ci-state button').click();
      const baseline = reads;
      failNextRead = true;
      await page.clock.fastForward(46_000);
      await panel.locator('.ir-feedback').filter({hasText:'CI temporarily unavailable'}).waitFor();
      assert.equal(await panel.locator('.ir-check').count(),2);
      await page.clock.fastForward(5500);
      await page.waitForFunction(() => document.querySelector('.ir-feedback')?.textContent === '');
      assert.equal(reads,baseline+2);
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
      await panel.locator('.ir-tabs button').nth(2).click();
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
      assert(draft.includes('boundary cases') && draft.includes('Integration tests') && draft.includes(head));
      await page.evaluate(()=> (window as any).review('preview'));
      const dock = page.locator('.app-preview');
      const input=dock.locator('.preview-address input:visible');
      await input.fill('https://remote.invalid');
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
      await dock.getByRole('tab').nth(1).click();
      assert.equal(await loaded.getByLabel('draft').inputValue(),'keep me');
      await dock.getByRole('button',{name:/收起工作区|Hide workspace/}).click();
      await dock.waitFor({state:'hidden'});
      await page.evaluate(async()=>{ const path='/js/workspace-dock.ts'; (await import(path)).openWorkspace('toggle'); });
      await dock.waitFor();
      assert.equal(await loaded.getByLabel('draft').inputValue(),'keep me');
      await dock.getByRole('tab').nth(1).press('Delete');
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
