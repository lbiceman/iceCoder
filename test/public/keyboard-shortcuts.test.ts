import { afterEach, expect, it } from 'vitest';
import { getLocale, setLocale } from '../../src/public/js/i18n.ts';
import { shortcutGroups } from '../../src/public/js/locales/shortcuts.ts';
import { shortcutKeys } from '../../src/public/js/models/shortcut-keys.ts';

const original = getLocale();
afterEach(() => setLocale(original));

it.each(['Win32', 'MacIntel', 'Linux x86_64'])('lists the same key combinations in both languages on %s', platform => {
  const keys = shortcutKeys(platform);
  setLocale('zh');
  const zh = shortcutGroups(keys);
  setLocale('en');
  const en = shortcutGroups(keys);
  expect(JSON.stringify(en)).not.toMatch(/\p{Script=Han}/u);
  expect(zh.map(g => g.items.length)).toEqual(en.map(g => g.items.length));
  expect(en.some(g => g.title === 'Windows wheel')).toBe(platform === 'Win32');
  const bindings = en.flatMap(group => group.items.flatMap(([, ...chords]) => chords));
  expect(bindings).toEqual(expect.arrayContaining([
    ...Object.values(keys.edit), keys.sidebar, keys.find, keys.files, keys.search,
    keys.commands, keys.caller, keys.pasteTerminal, 'F12', 'Ctrl+`', 'Ctrl+C', 'Shift+Enter',
  ]));
  expect(bindings).toContain(platform === 'MacIntel' ? '⇧⌘P' : 'Ctrl+Shift+P');
  expect(bindings).toContain(platform === 'MacIntel' ? '⇧⌘Z' : 'Ctrl+Y');
  expect(bindings).not.toContain('⌘`');
  for (const group of en) {
    expect(group.title.trim()).not.toBe('');
    for (const [action, ...chords] of group.items) {
      expect(action).not.toMatch(/^(window|common)\./);
      expect(new Set(chords).size).toBe(chords.length);
    }
  }
});
