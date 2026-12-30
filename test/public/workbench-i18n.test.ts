import { afterEach, describe, expect, it } from 'vitest';
import { getLocale, setLocale, t } from '../../src/public/js/i18n.ts';
import { checkStateLabel, formatGitStat, workbenchMessages, wt } from '../../src/public/js/locales/workbench.ts';
import { GitWorkspaceError, gitMessages } from '../../src/tools/builtin/git-review-errors.js';

const original = getLocale();
afterEach(() => setLocale(original));

describe('workbench localization', () => {
  it('has matching, non-empty placeholders and translations for both locales', () => {
    const slots = (s: string) => s.match(/\{\w+\}/g)?.sort() || [];
    for (const [key, { zh, en }] of Object.entries({ ...workbenchMessages, ...gitMessages })) {
      expect(zh.trim(), key).not.toBe('');
      expect(en.trim(), key).not.toBe('');
      expect(en, key).not.toMatch(/\p{Script=Han}/u);
      expect(slots(en), key).toEqual(slots(zh));
    }
  });

  it('formats title actions, file navigation and diff stats using the selected language', () => {
    setLocale('en');
    expect(t('window.hideSidebar', { key: 'Ctrl+B' })).toBe('Hide sidebar · Ctrl+B');
    expect(wt('source.toggleFold', { line: 42 })).toBe('Fold or expand line 42');
    expect(wt('repo.confirmSwitch', { branch: '发布/{tag}' })).toBe('Switch to 发布/{tag}?');
    expect(formatGitStat('1 file changed, 2 deletions(-)')).toBe('1 file changed · +0 −2');
    expect(formatGitStat('2 files changed, 1000 insertions(+)')).toBe('2 files changed · +1,000 −0');
    expect(checkStateLabel('success')).toBe('Passed');
    setLocale('zh');
    expect(t('window.version', { version: '2.1' })).toBe('版本 2.1');
    expect(wt('diff.viewLine', { line: 7 })).toBe('在文件中查看第 7 行');
    expect(formatGitStat('1 file changed, 1 insertion(+), 1 deletion(-)')).toBe('改动 1 个文件 · +1 −1');
    expect(formatGitStat('')).toBe('');
    expect(checkStateLabel('success')).toBe('通过');
    expect(checkStateLabel('custom')).toBe('custom');
  });

  it('keeps the original diagnostic and localizes nested Git errors per request', () => {
    const error = new GitWorkspaceError('partial_copy', { directory: '测试/{path}' }, new GitWorkspaceError('workspace_changed'));
    expect(error.localized('en')).toContain('Created 测试/{path}');
    expect(error.localized('en')).toContain('The workspace has changed');
    expect(error.localized('zh')).toBe(error.message);
    expect(error.message).toContain('工作区已变化');
  });
});
