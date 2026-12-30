// Build the app and desktop first. No visible windows, live services or API keys.
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');

if (process.argv.includes('--tool-worker')) {
  // Same Electron-as-Node bridge as the packaged agent, with deterministic tool calls.
  import('../../dist/tools/index.js').then(({ initializeToolSystem }) => {
    const sessions = new Map();
    process.on('message', async msg => {
      if (msg.type !== 'step') return;
      const { sessionId, args } = msg;
      if (!sessions.has(sessionId)) sessions.set(sessionId, initializeToolSystem({ sessionId, workDir: process.cwd(), llmAdapter: {
        async chat(messages) {
          const image = messages[0].content.find(part => part.type === 'image');
          assert.match(image.imageUrl, /^data:image\/jpeg;base64,.{1000}/);
          return {content:JSON.stringify({analyzed:true})};
        },
      } }));
      const { executor, registry } = sessions.get(sessionId);
      if (args.scenario === 'harness') {
        const { Harness } = await import('../../dist/harness/harness.js');
        let last = '', confirmations = 0, n = 0;
        const steps = [{action:'console'}, {action:'click', ref:'expired'}];
        const harness = new Harness({
          sessionId, memoryDir: path.resolve(process.cwd(), 'memory'),
          context: { systemPrompt: 'Inspect the active browser.', tools: registry.getDefinitions() },
          loop: {maxRounds: 4}, onConfirm: async () => { confirmations++; return false; },
        }, executor);
        await harness.run('Read the browser console', async (messages, options) => {
          assert(options.tools.some(tool => tool.name === 'browser'));
          if (n === 1) last = messages.findLast(m => m.role === 'tool')?.content || '';
          const usage = { inputTokens: 40, outputTokens: 10, totalTokens: 50, provider: 'offline' };
          const next = steps[n++];
          return next ? { content: '', usage, finishReason: 'tool_calls',
            toolCalls: [{ id:'browser-' + n, name:'browser', arguments:next }] }
            : { content: 'Console inspected.', usage, finishReason: 'stop' };
        });
        process.send({ type:'step-result', result: {success:true,output:JSON.stringify({last, confirmations})} });
        return;
      }
      const result = await executor.executeTool({ name: 'browser', arguments: args, id: 'call' });
      process.send({ type: 'step-result', result });
    });
    process.send({ type: 'ready' });
  });
} else if (!process.versions.electron) {
  const fs = require('node:fs');
  const temp = fs.realpathSync(require('node:os').tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'ice-preview-smoke-'));
  let bin = require('electron');
  // Some Windows checkouts have ACLs that prevent sandboxed Chromium processes
  // from loading DLLs. Use the unmodified local runtime under the temp profile.
  if (process.platform === 'win32' && !process.env.ELECTRON_OVERRIDE_DIST_PATH) {
    fs.cpSync(path.dirname(bin), path.join(root, 'runtime'), { recursive: true });
    bin = path.join(root, 'runtime', path.basename(bin));
  }
  const proc = spawn(bin, [__filename, '--disable-gpu', '--in-process-gpu'], {
    windowsHide: true, stdio: 'inherit', env: { ...process.env, ICE_PREVIEW_TEST_ROOT: root },
  });
  proc.on('exit', code => {
    process.exitCode = code ?? 1;
    if (path.dirname(fs.realpathSync(root)) === temp && path.basename(root).startsWith('ice-preview-smoke-')) {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  });
} else {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const { bindWebPreviews } = require('../dist/web-preview');
  const { IPC } = require('../dist/constants');
  const express = require('express');
  app.setPath('userData', path.join(process.env.ICE_PREVIEW_TEST_ROOT, 'profile'));
  app.commandLine.appendSwitch('host-resolver-rules', 'MAP docs.example.test 127.0.0.1');
  app.commandLine.appendSwitch('no-proxy-server');
  app.on('window-all-closed', () => {});
  app.whenReady().then(async () => {
    app.on('web-contents-created', (_e, contents) => {
      contents.on('did-fail-load', (_e,code,why,url) => console.error('load failed',contents.id,code,why,url));
      contents.on('render-process-gone', (_e,{reason,exitCode}) => console.error('renderer gone',contents.id,reason,exitCode));
      contents.on('did-finish-load', () => console.log('loaded',contents.id,contents.getURL()));
    });
    const watchdog = setTimeout(() => { console.error('Electron preview test timed out'); app.exit(1); }, 40000);
    const web = express();
    web.use('/api', (_, res) => res.json({}));
    web.use(express.static(path.resolve(__dirname, '../../dist/public')));
    const fixture = express();
    fixture.get('/start', (_req, res) => res.redirect('/'));
    fixture.use((req, res) => {
      res.set('X-Frame-Options', 'DENY').send('<!doctype html><meta charset=utf-8><title>Test</title>' +
        '<form onsubmit="event.preventDefault();document.querySelector(\'output\').textContent=this.q.value;console.warn(\'form sent\')">' +
        '<input name=q aria-label="Search"><input type=password><button>Submit</button></form><output></output>' +
        '<a href="/next">Next</a><h2>' + (req.path === '/next' ? 'Next page' : 'Start page') + '</h2>' +
        '<script>console.error("demo error");console.info(location.origin + "/reference")</script>');
    });
    const server = web.listen(0, '127.0.0.1');
    const site = fixture.listen(0, '127.0.0.1');
    await Promise.all([once(server, 'listening'), once(site, 'listening')]);
    const origin = 'http://127.0.0.1:' + server.address().port;
    const remote = 'http://docs.example.test:' + site.address().port;
    const local = 'http://127.0.0.1:' + site.address().port;
    const child = spawn(process.execPath, [__filename, '--tool-worker'], {
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true, cwd: app.getPath('userData'),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ICE_ELECTRON: '1', ICE_DATA_DIR: app.getPath('userData'),
        ICE_MEMORY_DIR: path.join(app.getPath('userData'), 'memory') },
    });
    const win = new BrowserWindow({ show: false, width: 1300, height: 800, webPreferences: {
      preload: path.resolve(__dirname, '../dist/preload.js'), sandbox: false, backgroundThrottling: false,
    } });
    const run = code => win.webContents.executeJavaScript(code);
    async function until(condition, what) {
      for (let i = 0; i < 120; i++) {
        if (await condition()) return;
        await wait(50);
      }
      throw new Error('Timed out: ' + what);
    }
    ipcMain.handle(IPC.WINDOW_CHROME_STATE, () => ({ focused: true, maximized: false }));
    try {
      await once(child, 'message', { signal: AbortSignal.timeout(15000) });
      bindWebPreviews(win, origin, child);
      await win.loadURL(origin);
      const session = await run('window.ChatSessionStore.getActiveSessionId() || "default"');
      async function step(args, ok = true, sessionId = session, uncertain = false) {
        const result = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('No IPC response')), 21000);
          const receive = msg => {
            if (msg.type !== 'step-result') return;
            clearTimeout(timer);
            child.off('message', receive);
            resolve(msg.result);
          };
          child.on('message', receive);
          child.send({ type: 'step', sessionId, args });
        });
        assert.equal(result.success, ok, args.action + ' ' + (result.error || result.output));
        if (!ok) assert.equal(Boolean(result.uncertain), uncertain);
        return ok ? JSON.parse(result.output) : result.error;
      }
      const guests = () => win.contentView.children.filter(v => v.webContents && v.webContents !== win.webContents);
      await run('const node = document.createElement("div"); node.innerHTML=ChatMarkdown.render("[Docs](' + remote + '/page?token=secret)"); document.getElementById("chat-messages").append(node);node.querySelector("a").click()');
      await until(() => guests().length === 1 && guests()[0].getBounds().width > 0, 'native view');
      const first = guests()[0].webContents;
      first.setBackgroundThrottling(false);
      await until(()=>first.getURL().startsWith(remote) && !first.isLoadingMainFrame(), 'remote fixture');
      assert.equal(await first.executeJavaScript('typeof iceDesktop + "/" + typeof require'), 'undefined/undefined');
      let data = await step({ action: 'snapshot' });
      assert.match(data.text, /Start page/);
      assert(!JSON.stringify(data).includes('secret'));
      assert.equal(data.controls.length, 3);
      const ref = name => data.controls.find(c => c.name === name).ref;
      await first.executeJavaScript('window.edits=0;document.addEventListener("input",()=>window.edits++)');
      const filled = await step({ action: 'fill', ref: ref('Search'), text: '中文表单' });
      assert.equal(filled.filled, true);
      assert(!JSON.stringify(filled).includes('中文表单'));
      data = await step({ action: 'snapshot' });
      assert.equal(data.controls.find(c => c.name === 'Search').matchesLastFill, true);
      assert(!JSON.stringify(data).includes('中文表单'));
      assert.equal((await step({ action:'fill', ref:ref('Search'), text:'中文表单' })).changed, false);
      assert.equal(await first.executeJavaScript('window.edits'),1);
      await step({ action: 'click', ref: ref('Submit') });
      await step({action:'click', ref:ref('Submit')},false);
      const requests = await step({action:'network'});
      assert(requests.requests.some(r=>r.status===200 && r.origin===remote));
      assert(!JSON.stringify(requests).includes('secret'));
      assert.deepEqual(await step({action:'screenshot'}),{analyzed:true});
      console.log('PASS limited network diagnostics, one-use dispatch refs and image transport (stub vision)');
      const logs = await step({ action: 'console' });
      assert(logs.console.some(v => v.level === 'warn' && v.text.includes('form sent')));
      assert(logs.console.some(v => v.level === 'error' && v.text.includes('demo error')));
      const trace = await step({scenario: 'harness'});
      assert.match(trace.last, /form sent/);
      assert.equal(trace.confirmations, 1);
      console.log('PASS Harness offered browser, read console, respected denied click');
      assert.match((await step({ action: 'snapshot' })).text, /中文表单/);
      await step({ action: 'click', ref: ref('Submit') }, false);
      await first.executeJavaScript(`document.querySelector('input').value = 'edited privately';
        document.querySelector('input').addEventListener('change', event => event.target.value = '')`);
      data = await step({ action: 'snapshot' });
      assert.equal(data.controls.find(c => c.name === 'Search').matchesLastFill, false);
      assert(!JSON.stringify(data).includes('edited privately'));
      await step({action:'fill',ref:ref('Search'),text:'reset by page'}, false, session, true);
      assert.equal(await first.executeJavaScript('window.edits'),2);
      console.log('PASS masked fill verification, user edits and uncertain page-side changes');
      await step({ action: 'snapshot' }, false, 'another-session');
      await step({ action: 'open', url: origin + '/api/config' }, false);
      console.log('PASS separate Chromium guest, snapshot, fill, click, console, stale refs and session boundary');
      await run('document.querySelector(".preview-bar button[aria-pressed]").click()');
      await until(() => run('document.querySelector(".preview-console")?.innerText.includes("form sent")'), 'console UI');
      assert.equal(await run('document.querySelector(".preview-console a").href'), remote + '/reference');
      await run('document.querySelector(".preview-console a").click()');
      await until(() => guests().length === 2 && guests()[1].webContents.getURL() === remote + '/reference', 'console link');
      await run('document.querySelector(".preview-tab:has([aria-selected=true]) .preview-icon").click()');
      await until(() => guests().length === 1, 'return to console');
      await run('document.querySelector(".preview-console button").click()');
      assert.equal((await step({action:'console'})).console.length, 0);
      const second = await step({ action: 'open', url: local + '/start' });
      assert.equal(second.url, local + '/');
      assert.equal(guests().length, 2);
      assert.equal(await run('document.querySelectorAll(".workspace-page iframe").length'), 0);
      await step({ action: 'click', ref: second.controls.find(c => c.name === 'Next').ref });
      await until(() => run('document.querySelector(".workspace-page:not([hidden]) .preview-address input").value.endsWith("/next")'), 'next page');
      assert(guests()[1].webContents.navigationHistory.canGoBack());
      assert.match((await step({ action: 'back' })).text, /Start page/);
      assert.match((await step({ action: 'forward' })).text, /Next page/);
      assert.match((await step({ action: 'reload' })).text, /Next page/);
      await run('document.querySelector(".preview-tabs [role=tab]").click()');
      assert.match((await step({action:'snapshot'})).text,/中文表单/);
      await run('document.querySelector(".workspace-tab-picker").click()');
      assert.equal(await run('document.querySelector(".preview-native").getBoundingClientRect().width'), 0);
      await step({ action: 'snapshot' }, false);
      await run('document.querySelector(".workspace-tab-picker").click()');
      await run('document.querySelector(".preview-tab:has([aria-selected=true]) .preview-icon").click()');
      await until(() => first.isDestroyed(), 'close and release');
      const field = 'document.querySelector(".workspace-page:not([hidden]) .preview-address input")';
      await run('const address=' + field + ';address.value="' + local + '/manual";address.form.requestSubmit()');
      await until(() => guests()[0].webContents.getURL().endsWith('/manual'), 'manual address navigation');
      await run('document.querySelector(".workspace-page:not([hidden]) .preview-bar button").click()');
      await until(() => guests()[0].webContents.getURL().endsWith('/next'), 'browser back button');
      assert.equal(win.isVisible(), false);
      console.log('PASS native local and remote tabs, UI console, clear, history, reload, hide picker, release');
    } finally {
      clearTimeout(watchdog);
      child.kill();
      if (!win.isDestroyed()) win.destroy();
      server.close();
      site.close();
    }
  }).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
}
