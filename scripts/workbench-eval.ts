/** Offline browser integration. GitHub endpoints are fixtures; no credentials, user data or live PRs. */
import { createServer } from 'vite';
import path from 'node:path';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import type { Delivery } from '../src/types/github-delivery.js';

const dir=process.env.ICE_WORKBENCH_SCREENSHOTS;
if(dir)await mkdir(dir,{recursive:true});
const app=await createServer({configFile:false,root:path.resolve('src/public'),
  server:{host:'127.0.0.1',port:0,hmr:false,watch:null},logLevel:'error'});
try{
  await app.listen();
  const origin=new URL(app.resolvedUrls!.local[0]).origin;
  const browser=await chromium.launch({headless:true});
  try{
    for(const width of [1280,390]){
      const page=await browser.newPage({viewport:{width,height:860}});
      const errors:string[]=[];
      page.on('pageerror',e=>errors.push(e.message));
      page.setDefaultTimeout(8000);
      let posts=0;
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
          return route.fulfill({json:view});
        }
        return route.continue();
      });
      await page.goto(origin+'/workbench-test');
      const panel=page.locator('dialog.ice-review');
      await panel.locator('.ir-delivery input').fill('Fix validation');
      const publish=panel.getByRole('button',{name:/创建草稿 PR|Create draft PR/});
      page.once('dialog',d=>d.dismiss());
      await publish.click();
      assert.equal(posts,0);
      page.once('dialog',d=>d.accept());
      await publish.click();
      await panel.locator('.ir-delivery h2').filter({hasText:'#15'}).waitFor();
      assert.equal(posts,1);
      assert.equal(await panel.locator('.ir-delivery img').count(),0);
      assert(await panel.evaluate(e=>e.scrollWidth<=e.clientWidth+1));
      if(dir)await page.screenshot({path:path.join(dir,'delivery-'+width+'.png')});
      await panel.getByRole('button',{name:/带回对话|Investigate/}).click();
      const draft=await page.locator('#chat-input').inputValue();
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
      console.log('PASS',width,'confirmed draft, CI, comments, preview, workspace change, agent steering retry');
    }
  }finally{ await browser.close(); }
}finally{ await app.close(); }
