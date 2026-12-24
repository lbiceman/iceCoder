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
      let overviews = 0;
      page.on('pageerror', e => errors.push(e.message));
      await page.routeWebSocket('**/*', ws => {
        if (demo) ws.send(JSON.stringify({ type:'connected',activeSessionId:'default',
          workspaceRoot:'D:/projects/checkout',defaultWorkDir:'D:/projects/checkout' }));
      });
      await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== spaOrigin) return route.abort();
        if (demo && url.pathname === '/api/sessions') return route.fulfill({json:{
          activeSessionId:'default',defaultWorkDir:'D:/projects/checkout',
          sessionRunStates:[{sessionId:'monitor',phase:'running'}],
          sessions:[
            {id:'default',title:'New',messageCount:0,updatedAt:3},
            {id:'recent',title:'核对结算结果',messageCount:4,updatedAt:2},
            {id:'monitor',title:'运行集成测试',messageCount:6,updatedAt:1},
          ],
        }});
        if (url.pathname === '/api/sessions/default/review') {
          if (url.searchParams.get('view') === 'overview') {
            overviews++;
            return route.fulfill({json:{branch:'fix/validation',changed:2}});
          }
          return route.fulfill({json:{branch:'fix/validation',files:[],head:'abc',revision:'rev1'}});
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
        await page.locator('.ice-recent:visible button').first().filter({hasText:'运行集成测试'}).waitFor();
        assert.equal(overviews,1);
        if (dir) await page.screenshot({path:path.join(dir,'project-'+width+'.png')});
        await project.click();
        await page.locator('dialog.ice-review .ir-branch').filter({hasText:'fix/validation'}).waitFor();
        await page.locator('dialog.ice-review .ir-close').click();
        await page.locator('dialog.ice-review').waitFor({state:'detached'});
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
        if(url.origin==='http://127.0.0.1:52123')return route.fulfill({contentType:'text/html',body:'<main>Local fixture</main>'});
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
      const panel=page.locator('dialog.ice-review');
      await panel.locator('.ir-delivery input').fill('Fix validation');
      await panel.locator('.ir-delivery textarea').fill('Rechecked totals');
      const reopen = async (tab: string) => {
        await panel.locator('.ir-close').click();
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
      const draft=await page.locator('#chat-input').inputValue();
      await panel.waitFor({state:'detached'});
      assert(draft.includes('boundary cases') && draft.includes('Integration tests') && draft.includes(head));
      await page.evaluate(()=> (window as any).review('preview'));
      const input=panel.locator('.ir-preview input');
      await input.fill('https://remote.invalid');
      await input.press('Enter');
      assert.equal(await panel.locator('iframe').isVisible(),false);
      await input.fill('http://127.0.0.1:52123');
      await input.press('Enter');
      await panel.frameLocator('iframe').getByText('Local fixture').waitFor();
      await panel.getByRole('button',{name:/390px/}).click();
      assert((await panel.locator('iframe').boundingBox())!.width<=390);
      await page.evaluate(()=>{(window as any).sid='s2';(window as any).changed();});
      await panel.waitFor({state:'detached'});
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
