/** Real Chromium keyboard → xterm → local WebSocket → PTY, in a disposable project. */
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import express from 'express';
import { createServer } from 'vite';
import { saveSessionWorkspace } from '../src/harness/session-workspace-store.js';
import { attachWorkspaceTerminals, closeWorkspaceTerminals } from '../src/web/workspace-terminal.js';

const dir = await mkdtemp(path.join(tmpdir(), 'ice-pty-browser-'));
const root = path.join(dir, 'sample project');
const standalone = process.argv.includes('--standalone');
const sandbox = standalone || process.argv.includes('--sandbox');
try {
  process.env.ICE_CONFIG_PATH = path.join(dir, 'config.json');
  await writeFile(process.env.ICE_CONFIG_PATH, JSON.stringify({sandboxEnabled:sandbox}));
  await mkdir(root);
  if (standalone) {
    process.env.ICE_DEFAULT_WORK_DIR = dir;
    process.env[process.platform === 'win32' ? 'USERPROFILE' : 'HOME'] = root;
  } else {
    await saveSessionWorkspace(dir,'default',{lockedRoot:root,referenceReads:[],changeCount:0});
  }
  const app = express();
  app.get('/demo', (_,res)=>res.type('html').send(`
    <!doctype html><html lang="zh" data-shell="desktop" data-theme="dark">
    <meta charset="utf-8"><link rel="stylesheet" href="/css/style.css">
    <div id="app"><main class="app-main"></main></div>
    <script type="module">import '/js/window-chrome.ts'; import {openWorkspace} from '/js/workspace-dock.ts';
    window.ChatSessionStore={getActiveSessionId:()=> 'default',getSessionWorkspace:()=>''};openWorkspace('preview')</script>`));
  const server = app.listen(0,'127.0.0.1');
  // CSS imports load the Vite client. Share our ephemeral port so parallel
  // runs never compete for 24678 or leave a reconnect loop in the browser.
  const vite = await createServer({configFile:false,root:path.resolve('src/public'),
    server:{middlewareMode:true,hmr:{server},watch:null},logLevel:'error'});
  app.use(vite.middlewares);
  attachWorkspaceTerminals(server,dir);
  let transport:import('node:stream').Duplex | undefined;
  server.on('upgrade',(req,socket) => {
    if (req.url?.startsWith('/api/workspace/terminal?')) transport = socket;
  });
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1360,height:820}});
    page.setDefaultTimeout(sandbox ? 30000 : 12000);
    const errors: string[] = [];
    page.on('pageerror',e=>{ if (errors.length < 5) errors.push(e.message); });
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    const address = server.address();
    assert(address && typeof address!=='string');
    await page.goto('http://127.0.0.1:'+address.port+'/demo');
    await page.locator('.workspace-tool[data-tool="terminal"]').waitFor();
    await page.keyboard.press('Control+Backquote');
    const pane = page.locator('.workspace-console:visible');
    const rows = pane.locator('.xterm-rows');
    const state = page.locator('.workspace-bar .workspace-path:visible');
    try {
      const input = pane.locator('textarea:focus');
      const notice = page.locator('.workspace-terminal-notice:visible');
      const submit = async (command:string) => {
        if (standalone) await notice.waitFor();
        await input.waitFor({ state:'attached' });
        await page.keyboard.type(command);
        await page.keyboard.press('Enter');
      };
      const line = (text:string) => rows.locator(':scope > div').filter({hasText:new RegExp('^\\s*'+text+'\\s*$')});
      const output = (text:string) => line(text).first().waitFor({state:'attached'});
      await submit('echo ICE_FIRST');
      await output('ICE_FIRST');
      const label = (await state.innerText()).split(' · ');
      assert.equal(label[1],sandbox ? '沙箱' : '本机');
      const cwd = label[2];
      if (standalone) {
        assert.equal(path.dirname(cwd),path.join(root,'iceCoder-workspaces'));
        assert.match(await notice.innerText(), /独立目录/);
        await notice.getByRole('button',{name:'打开项目'}).click();
        await page.getByRole('dialog').getByRole('button',{name:'取消'}).click();
        await pane.click();
      } else assert.equal(cwd,root);
      const bash = label[0] === 'Bash';
      if (process.argv.includes('--expect-bash')) assert.equal(label[0], 'Bash');
      if (process.platform === 'win32' && sandbox && !bash) {
        assert.equal(label[0],'CMD');
        assert.match(await notice.innerText(), /沙箱内无法启动 Bash/);
      }
      if (bash) {
        await submit('echo BASH_$BASH_VERSION');
        await output('BASH_[0-9]+.*');
        if (process.argv.includes('--git-interactive') || (process.platform === 'win32' && process.argv.includes('--devtools'))) {
          await writeFile(path.join(cwd,'ice-untracked.txt'),'test\n');
          await submit('git init -q -b ice-tab-check && git config --local core.hooksPath /dev/null && echo ICE_REPO_READY');
          await output('ICE_REPO_READY');
          await rows.getByText('(ice-tab-check)',{exact:false}).first().waitFor({state:'attached',timeout:5000});
          const promptColors = await rows.evaluate(el => new Set(Array.from(el.querySelectorAll('span'))
            .filter(s=>s.textContent?.trim()).map(s=>getComputedStyle(s).color)).size);
          console.log('Prompt foreground colors:',promptColors);
          // A real Tab must expand the subcommand before Enter. File name
          // completion alone would also work in a bare Bash without git-completion.
          await page.keyboard.type('git statu');
          await page.keyboard.press('Tab');
          await rows.locator(':scope > div').filter({hasText:/\$ git status\s*$/})
            .last().waitFor({state:'attached', timeout:5000});
          assert(await input.count(), 'Tab should not move focus away from the terminal');
          await submit(' --short');
          await output('[?][?] ice-untracked[.]txt');
          assert(promptColors >= 3,'expected a colored prompt');
          const colored = await line('[?][?] ice-untracked[.]txt').last().evaluate(row => {
            const text = [...row.querySelectorAll('span')].filter(s=>s.textContent?.trim());
            return new Set(text.map(s=>getComputedStyle(s).color)).size > 1;
          });
          assert(colored, 'git status should color the untracked marker');
          await page.keyboard.type('git branch --show-cur');
          await page.keyboard.press('Tab');
          await rows.locator(':scope > div').filter({hasText:/\$ git branch --show-current\s*$/})
            .last().waitFor({state:'attached',timeout:5000});
          await page.keyboard.press('Enter');
          await output('ice-tab-check');
          // Only touch the disposable repository. Use an empty commit to
          // test real ref completion and a changing prompt without user hooks.
          await submit('git -c user.name=Test -c user.email=test@example.invalid commit -qm init --allow-empty --no-gpg-sign && git branch ice-feature-demo && echo ICE_BRANCH_READY');
          await output('ICE_BRANCH_READY');
          await page.keyboard.type('git switch ice-feat');
          await page.keyboard.press('Tab');
          await rows.locator(':scope > div').filter({hasText:/\$ git switch ice-feature-demo\s*$/})
            .last().waitFor({state:'attached',timeout:5000});
          await page.keyboard.press('Enter');
          await rows.getByText('(ice-feature-demo)',{exact:false}).first().waitFor({state:'attached',timeout:5000});
          console.log('PASS Git subcommand, flag and branch Tab, focus, live branch prompt and git status colors');
        }
        await submit('ICE_RESUME=$$ && echo ICE_ARMED');
        await output('ICE_ARMED');
        assert(transport);
        const reconnect = page.waitForEvent('websocket',ws=>ws.url().includes('/api/workspace/terminal?'));
        transport.destroy();
        await reconnect;
        await page.waitForFunction(() => document.querySelector('.workspace-terminal-bar .workspace-path')
          ?.textContent?.startsWith('Bash'));
        await submit('test "$ICE_RESUME" = "$$" && echo ICE_RESUMED');
        await output('ICE_RESUMED');
        console.log('PASS dropped transport preserved the original Bash process');
      }
      if (process.argv.includes('--devtools')) {
        await writeFile(path.join(cwd,'package.json'),JSON.stringify({
          name:'terminal-smoke',version:'1.0.0',scripts:{test:'node test.cjs'},
        }));
        await writeFile(path.join(cwd,'test.cjs'),"console.log('ICE_NPM_OK')");
        await submit('git init -q && git status --short && echo ICE_GIT_OK');
        await output('ICE_GIT_OK');
        await submit('node --version');
        await output('v[0-9]+[.][0-9]+[.][0-9]+');
        await submit('npm test');
        await output('ICE_NPM_OK');
        console.log('PASS git init/status, Node and npm test inside the terminal');
      }
      await submit('echo ICE_CWD > receipt.txt');
      if (sandbox) await submit('echo OUTSIDE > "../outside.txt"');
      await submit('echo ICE_WRITTEN');
      await output('ICE_WRITTEN');
      assert.equal((await readFile(path.join(cwd,'receipt.txt'),'utf8')).trim(),'ICE_CWD');
      if (sandbox) await assert.rejects(readFile(path.join(cwd,'..','outside.txt')), {code:'ENOENT'});
      console.log('PASS',label[0],label[1],standalone ? 'standalone directory and open-project dialog' : 'immediate input and project directory');
      await page.locator('.workspace-tool[data-tool="preview"]').click();
      await page.keyboard.press('Control+Backquote');
      await input.waitFor({state:'attached'});
      await page.keyboard.press('Control+Backquote');
      assert.equal(await page.locator('.workspace-console').count(),1);
      // xterm only renders visible rows. Check the last marker, since a
      // multi-line prompt may have scrolled the initial one off screen.
      await output('ICE_WRITTEN');
      await page.keyboard.type('echo ICE_EDITX');
      await page.keyboard.press('Backspace');
      await page.keyboard.press('Enter');
      await output('ICE_EDIT');
      await page.keyboard.press('ArrowUp');
      await page.keyboard.press('Enter');
      await line('ICE_EDIT').nth(1).waitFor({state:'attached'});
      await page.evaluate(()=>navigator.clipboard.writeText('echo ICE_PASTED'));
      await page.keyboard.press('Control+v');
      await page.keyboard.press('Enter');
      await output('ICE_PASTED');
      const text = await line('ICE_PASTED').first().boundingBox();
      assert(text);
      await page.mouse.dblclick(text.x + 12, text.y + text.height / 2);
      await page.keyboard.press('Control+c');
      assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),'ICE_PASTED');
      await page.mouse.click(text.x + 12, text.y + text.height / 2);
      await page.keyboard.insertText('echo 中文终端');
      await page.keyboard.press('Enter');
      await output('中文终端');
      if (bash) {
        await submit('echo BUSY && sleep 30');
        await output('BUSY');
        // Wait for the foreground process to take over the console.
        await page.waitForTimeout(450);
        await page.keyboard.press('Control+c');
      } else {
        await page.keyboard.type('echo SHOULD_NOT_BE_SENT');
        await page.keyboard.press('Control+c');
      }
      // Wait for a fresh prompt before typing, as a user would.
      await page.waitForFunction(() => {
        const rows = document.querySelector('.workspace-console .xterm-rows');
        const last = Array.from(rows?.children ?? []).map(row=>row.textContent?.trim()).filter(Boolean).at(-1);
        return last === '$' || last?.endsWith('>') || last?.endsWith('#');
      });
      await submit('echo ICE_RESUMED');
      await output('ICE_RESUMED');
      console.log('PASS switch back, focus, editing, command history, clipboard copy/paste, Chinese and Ctrl+C');
      const dock = page.locator('#workspace-dock');
      if (process.env.ICE_WORKBENCH_SCREENSHOTS) {
        const name = standalone ? 'standalone.png' : sandbox ? 'sandbox.png' : 'pty.png';
        await dock.screenshot({path:path.join(process.env.ICE_WORKBENCH_SCREENSHOTS,name)});
      }
      await page.setViewportSize({width:1100,height:740});
      await submit('echo ICE_RESIZED');
      await output('ICE_RESIZED');
      await page.setViewportSize({width:1360,height:820});
      await dock.getByRole('button',{name:'新建终端'}).click();
      await submit('echo ICE_SECOND');
      await output('ICE_SECOND');
      assert.equal((await state.innerText()).split(' · ')[2],cwd);
      assert.doesNotMatch(await rows.textContent() || '',/ICE_FIRST/);
      await dock.getByRole('tab',{name:'终端 1'}).click();
      await output('ICE_RESIZED');
      // Switching as the columns change used to drop the first character
      // in Git Bash. Exercise both immediate input and a settled prompt.
      for (let i = 0; i < 6; i++) {
        await page.setViewportSize({width:1200 + (i % 3) * 80, height:740 + (i % 2) * 80});
        await dock.getByRole('tab',{name:'终端 2'}).click();
        await output('ICE_SECOND');
        await dock.getByRole('tab',{name:'终端 1'}).click();
        if (i % 2) await page.waitForTimeout(400);
        await submit('echo ICE_SWITCH_' + i);
        await output('ICE_SWITCH_' + i);
      }
      if (process.argv.includes('--devtools')) {
        await writeFile(path.join(cwd,'resize.cjs'), [
          "process.stdin.setRawMode(true).resume()",
          "process.stdout.once('resize', () => {console.log('ICE_SIZE_CHANGED');process.exit(0)})",
          "console.log('ICE_WATCH_SIZE')",
          "setTimeout(() => process.exit(1), 8000)",
        ].join('\n'));
        await submit('node resize.cjs');
        await output('ICE_WATCH_SIZE');
        await page.setViewportSize({width:1100,height:760});
        await output('ICE_SIZE_CHANGED');
        console.log('PASS running program received terminal resize');
      }
      await submit('exit');
      await dock.getByRole('button',{name:'重启终端'}).click();
      await submit('echo ICE_RESTARTED');
      await output('ICE_RESTARTED');
      assert.equal((await state.innerText()).split(' · ')[2],cwd);
      assert.doesNotMatch(await rows.textContent() || '',/ICE_RESIZED/);
      assert.deepEqual(errors,[]);
      console.log('PASS resize while typing, two independent terminal tabs, exit and restart');
    } catch (err) {
      console.error((await page.locator('#workspace-dock').innerText()).slice(-700));
      throw err;
    }
  } finally {
    await browser.close();
    closeWorkspaceTerminals();
    server.close();
    await vite.close();
  }
} finally {
  await rm(dir, {recursive:true,force:true,maxRetries:5});
}
