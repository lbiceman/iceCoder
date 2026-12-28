/** Drive the real review UI and routes against a disposable repository and local bare remote. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import express from 'express';
import { createServer } from 'vite';
import { resolveGitExecutable } from '../src/tools/builtin/git-tool.js';
import { resolveEffectiveWorkspaceRoot, saveSessionWorkspace } from '../src/harness/session-workspace-store.js';
import { registerReviewRoutes } from '../src/web/routes/session-review.js';

for (const locale of ['zh', 'en'] as const) await run(locale);

async function run(locale: 'zh' | 'en') {
  const dir = await mkdtemp(path.join(tmpdir(), 'ice-review-browser-'));
  const repo = path.join(dir, 'repo');
  const shots = process.env.ICE_WORKBENCH_SCREENSHOTS;
  const git = (...args: string[]) => execFileSync(resolveGitExecutable(), args, {
    cwd: repo, encoding: 'utf8', windowsHide: true,
  }).trim();
  try {
    await mkdir(repo);
    if (shots) await mkdir(shots, { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Example');
    git('config', 'user.email', 'example@example.invalid');
    git('config', 'commit.gpgSign', 'false');
    git('config', 'core.autocrlf', 'false');
    const save = (price: number) => writeFile(path.join(repo, 'checkout.ts'),
      'export function total(count: number) {\n  const price = ' + price + ';\n  return price * count;\n}\n' +
      '\n'.repeat(12) + 'export const unitPrice = ' + (price * 2) + ';\n');
    await save(15);
    git('add', 'checkout.ts');
    git('commit', '-qm', '初始化结算逻辑');
    await save(18);
    git('commit', '-qam', '调整商品价格');
    await save(29);
    git('init', '-q', '--bare', '-b', 'main', path.join(dir, 'remote.git'));
    git('remote', 'add', 'origin', path.join(dir, 'remote.git'));
    await saveSessionWorkspace(dir, 'demo', { lockedRoot: repo, referenceReads: [], changeCount: 0 });
    assert.equal((await resolveEffectiveWorkspaceRoot(dir, 'demo', repo)).lockedRoot, repo);
    const app = express();
    const router = express.Router();
    registerReviewRoutes(router, { sessionsDir: dir, rejectUnsafeSessionId(res, id) {
      if (id === 'demo') return false;
      res.sendStatus(403);
      return true;
    }, createSessionRecord: async () => { throw Error('No other workspaces'); } });
    app.use('/api/sessions', express.json(), router);
    app.get('/demo', (_, res) => res.type('html').send(`
      <!doctype html><html lang="zh" data-shell="desktop" data-theme="dark">
      <meta charset="utf-8"><link rel="stylesheet" href="/css/style.css">
      <div id="app"><main class="app-main"></main></div>
      <script type="module">import '/js/modal.ts';import {openReview} from '/js/review-panel.ts';
      window.ChatSessionStore={getActiveSessionId:()=> 'demo'};openReview('git')</script>`));
    const vite = await createServer({ configFile: false, root: path.resolve('src/public'),
      server: { middlewareMode: true, hmr: false, watch: null }, logLevel: 'error' });
    app.use(vite.middlewares);
    const server = app.listen(0, '127.0.0.1');
    const browser = await chromium.launch({ headless: true });
    try {
      // Deliberately disagree with the OS/browser language.
      const page = await browser.newPage({ viewport: { width: 1360, height: 820 }, locale: locale === 'en' ? 'zh-CN' : 'en-US' });
      await page.addInitScript(lang => localStorage.setItem('ice-locale', lang), locale);
      page.setDefaultTimeout(12000);
      const errors: string[] = [];
      page.on('pageerror', e => errors.push(e.message));
      const address = server.address();
      assert(address && typeof address !== 'string');
      await page.goto('http://127.0.0.1:' + address.port + '/demo');
      const review = page.locator('.workspace-review');
      const click = (name: RegExp) => review.getByRole('button', { name }).first().click();
      const confirm = async () => {
        const response = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/review'));
        await page.locator('.modal-btn.primary').click();
        const res = await response;
        assert(res.ok(), await res.text());
        await page.locator('.modal-overlay').waitFor({ state: 'detached' });
        await review.locator('.ir-content:not([inert])').waitFor();
      };
      const shot = async (name: string) => {
        assert(await review.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
        if (shots) await page.locator('.workspace-dock').screenshot({ path: path.join(shots, name + (locale === 'en' ? '-en' : '') + '.png') });
      };
      await review.locator('.ir-file').first().click();
      await click(/并排对比|Side by side/);
      await review.locator('.ir-pair .ir-add').filter({ hasText: '29' }).waitFor();
      await review.locator('.ir-pair .ir-del').filter({ hasText: '18' }).waitFor();
      const nav = review.locator('.ir-diff-nav');
      await nav.getByRole('button', {name:/下一处差异|Next change/}).click();
      assert.equal(await nav.locator('small').innerText(), '2/2');
      assert.equal(await review.locator('.ir-hunk').last().getAttribute('aria-current'), 'true');
      await nav.getByRole('button', {name:/上一处差异|Previous change/}).click();
      assert.equal(await nav.locator('small').innerText(), '1/2');
      await shot('split');
      await click(/^文件历史$|^File history$/);
      await review.locator('.ir-history .ir-path').filter({hasText:'checkout.ts'}).waitFor();
      await review.locator('.ir-log article').first().waitFor();
      await click(/^所有文件$|^All files$/);
      await review.locator('.ir-history .ir-path').filter({hasText:'checkout.ts'}).waitFor({state:'detached'});
      console.log('PASS',locale,'file history and return to full repository');
      await click(/^PR \/ CI$/);
      await review.locator('.ir-empty').filter({ hasText: locale === 'en' ? /github.com repositories only/ : /仅支持 github.com/ }).waitFor();
      await click(/^对比$|^Compare$/);
      await review.locator('.ir-log article').first().waitFor();
      assert.equal(await review.locator('.ir-range button').last().textContent(), locale === 'en' ? 'Compare code' : '对比代码');
      await page.setViewportSize({ width: 390, height: 820 });
      await shot('history-narrow');
      await page.setViewportSize({ width: 1360, height: 820 });
      await shot('history');
      await click(/对比代码|^Compare code$/);
      await review.locator('.ir-comparison').filter({ hasText: locale === 'en' ? /1 file changed/ : /改动 1 个文件/ }).waitFor();
      await review.locator('.ir-file').first().click();
      await review.locator('.ir-pair .ir-add').filter({ hasText: '18' }).waitFor();
      assert.equal(await review.locator('.ir-code').getByText(/29;/).count(), 0);
      await click(/^对比$|^Compare$/);
      await review.locator('.ir-range select').last().selectOption('WORKTREE');
      await click(/对比代码|^Compare code$/);
      await review.locator('.ir-file').first().click();
      await review.locator('.ir-pair .ir-add').filter({ hasText: '29' }).waitFor();
      await shot('working-tree');
      await click(/^分支$|^Branches$/);
      await review.locator('.ir-branches input').first().fill('invalid branch');
      await click(/新建并切换|Create & switch/);
      await page.locator('.modal-overlay').filter({ hasText: locale === 'en' ? 'Confirm Git operation' : '确认 Git 操作' }).waitFor();
      await page.locator('.modal-btn.primary').click();
      await review.locator('.ir-feedback').filter({ hasText: locale === 'en' ? 'Enter a valid name' : '请输入有效的新分支名称' }).waitFor();
      assert.equal(git('branch', '--show-current'), 'main');
      await review.locator('.ir-branches input').first().fill('feature/cart');
      await click(/新建并切换|Create & switch/);
      await confirm();
      await review.locator('.ir-branch-title').filter({ hasText: 'feature/cart' }).waitFor();
      assert.equal(git('branch', '--show-current'), 'feature/cart');
      await shot('branches');
      await click(/贮藏修改|^Stash$/);
      await confirm();
      assert.equal(git('status', '--porcelain'), '');
      await click(/^应用$|^Apply$/);
      await confirm();
      await click(/^代码审查$|^Review$/);
      await click(/全部暂存|Stage all/);
      await confirm();
      await review.locator('.ir-commit textarea').fill('更新单价');
      await click(/提交已暂存|Commit staged/);
      await confirm();
      assert.equal(git('log', '-1', '--format=%s'), '更新单价');
      await click(/^分支$|^Branches$/);
      await click(/^推送$|^Push$/);
      await confirm();
      assert.equal(git('--git-dir=' + path.join(dir, 'remote.git'), 'rev-parse', 'refs/heads/feature/cart'), git('rev-parse', 'HEAD'));
      git('--git-dir=' + path.join(dir, 'remote.git'), 'branch', 'review/cart', 'feature/cart');
      await click(/^获取$|^Fetch$/);
      await confirm();
      await shot('remote');
      await page.setViewportSize({ width: 390, height: 820 });
      await shot('remote-narrow');
      assert((await review.locator('.ir-repo-actions label select').boundingBox())!.width > 230);
      await click(/^签出并跟踪$|Check out & track/);
      await confirm();
      assert.equal(git('branch', '--show-current'), 'review/cart');
      assert.equal(git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/review/cart');
      assert.deepEqual(errors, []);
      console.log('PASS', locale, 'localized Git errors, split diff, commit & workspace comparison, create branch, stash, apply, stage all, commit, local push, fetch and track remote branch');
    } finally {
      await browser.close();
      server.closeAllConnections();
      server.close();
      await vite.close();
    }
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}
