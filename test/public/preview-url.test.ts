import { it, expect } from 'vitest';
import { addressDestination, localOrigins, previewAddress, previewLabel, workspaceAddress } from '../../src/public/js/models/preview-url.ts';

const host = new URL('http://127.0.0.1:1024');

it('suggests local services from terminal output without exposing credentials or opening iceCoder', () => {
  const text = 'Local: http://127.0.0.1:5173/?token=test\n localhost:1024 fake.localhost:4000 http://localhost:8080@external.com https://[::1]:3000/';
  expect(localOrigins(text, host).map(url => url.href)).toEqual(['http://127.0.0.1:5173/', 'https://[::1]:3000/']);
});

it.each([
  ['docs.example.org/帮助', 'https://docs.example.org/%E5%B8%AE%E5%8A%A9'],
  ['https://example.org/a?b=1&c=2#s', 'https://example.org/a?b=1&c=2#s'],
  ['http://dev.lan:8080', 'http://dev.lan:8080/'],
  ['localhost:4000/path', 'http://localhost:4000/path'],
  ['5173', 'http://localhost:5173/'],
])('allows deliberate web and local navigation to %s', (value, href) => {
  expect(workspaceAddress(value, host)?.href).toBe(href);
});

it.each(['javascript:alert(1)', '//evil.com', 'mailto:a@b.com', 'file:///C:/a', 'data:text/html,hello',
  'https://user:secret@example.org', 'https://example.org:0', 'https://ex\\ample.org',
  'http://localhost.:1024', 'http://[::1]:1024/api', '127.0.0.1:1024', 'http://127.1:1024',
  'http://0.0.0.0:1024', 'http://127.0.0.2:1024', 'http://[::ffff:7f00:1]:1024',
])('does not turn rejected addresses into external previews: %s', raw => {
  expect(workspaceAddress(raw, host)).toBeNull();
});

it('only searches on explicit address bar submissions and never searches for blocked addresses', () => {
  const query = 'Electron 侧边栏';
  expect(workspaceAddress(query, host)).toBeNull();
  expect(addressDestination(query, host)?.searchParams.get('q')).toBe(query);
  for (const invalid of ['user@example.com', 'C:\\cache', 'javascript:1', '127.0.0.1:1024', 'file://test', 'https://u:p@docs.com']) {
    expect(addressDestination(invalid, host)).toBeNull();
  }
});

it('also prevents recursive remote/mobile app navigation', () => {
  expect(workspaceAddress('https://app.example.org/chat', new URL('https://app.example.org'))).toBeNull();
});

it('distinguishes routes on one server without exposing query values', () => {
  expect(previewLabel(new URL('http://localhost:3000/订单?token=secret'))).toBe('订单 · 3000');
  expect(previewLabel(new URL('http://localhost:3000/#/reports'))).toContain('reports');
});

it.each([
  ['5173', 'http://localhost:5173/'],
  [':3000/cart', 'http://localhost:3000/cart'],
  [' localhost:8787 ', 'http://localhost:8787/'],
  ['127.0.0.1:5174/?q=1#top', 'http://127.0.0.1:5174/?q=1#top'],
  ['https://[::1]:443/', 'https://[::1]/'],
])('recognizes local preview address %s', (raw, expected) => {
  expect(previewAddress(raw, host)?.href).toBe(expected);
});

it.each([
  '', 'localhost:70000', '0', 'https://remote.invalid', 'file:///C:/demo',
  'http://u:p@localhost:3000', 'http://localhost.example.org', 'javascript:alert(1)',
  'localhost:1024', 'http://127.0.0.1:1024/api', 'http://[::1]:1024',
])('rejects non-local, invalid or recursive preview %s', raw => {
  expect(previewAddress(raw, host)).toBeNull();
});
