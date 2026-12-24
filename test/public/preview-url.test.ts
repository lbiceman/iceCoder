import { it, expect } from 'vitest';
import { localOrigins, previewAddress, previewLabel } from '../../src/public/js/models/preview-url.ts';

const host = new URL('http://127.0.0.1:1024');

it('suggests local services from terminal output without exposing credentials or opening iceCoder', () => {
  const text = 'Local: http://127.0.0.1:5173/?token=test\n localhost:1024 fake.localhost:4000 http://localhost:8080@external.com https://[::1]:3000/';
  expect(localOrigins(text, host).map(url => url.href)).toEqual(['http://127.0.0.1:5173/', 'https://[::1]:3000/']);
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
