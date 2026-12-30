import { httpLink } from './web-links.ts';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Only user-selected local development servers. Never embed iceCoder itself, even via another loopback name. */
export function previewAddress(input: string, host: Location | URL = location): URL | null {
  let value = input.trim();
  if (!value || /[\s\\]/.test(value)) return null;
  if (/^:?\d{1,5}(?:[/?#]|$)/.test(value)) value = 'localhost:' + value.replace(/^:/, '');
  if (!/^https?:\/\//i.test(value)) value = 'http://' + value;
  try {
    const url = new URL(value);
    if (!LOOPBACK.has(url.hostname) || url.username || url.password || url.port === '0') return null;
    if (url.origin === host.origin || (LOOPBACK.has(host.hostname) && url.port === host.port && url.protocol === host.protocol)) return null;
    return url;
  } catch {
    return null;
  }
}

/** Only explicit user navigation may leave the local development server list. */
export function workspaceAddress(input: string, host: Location | URL = location): URL | null {
  const value = input.trim();
  const local = previewAddress(value, host);
  if (local) return local;
  const explicit = /^https?:\/\//i.test(value);
  if (!explicit && !/^[\p{L}\d.-]+\.[\p{L}\d-]+(?::\d+)?(?:[/?#]|$)/u.test(value)) return null;
  const url = httpLink(explicit ? value : 'https://' + value);
  if (!url) return null;
  // Never fall through to web preview for a rejected local address, even
  // through canonicalized IPv4, IPv6 or a DNS trailing dot.
  const name = url.hostname.replace(/\.+$/, '');
  if (/^(?:.*\.)?localhost$|^127\.|^0\.0\.0\.0$|^\[::(?:1|ffff:.*)?\]$/.test(name)) return null;
  if (name === host.hostname.replace(/\.+$/, '') && url.protocol === host.protocol && url.port === host.port) return null;
  return url;
}

/** Search only from an explicit address-bar submission, never from chat or tool input. */
export function addressDestination(raw: string, host: Location | URL = location): URL | null {
  const value = raw.trim();
  const url = workspaceAddress(value, host);
  if (url) return url;
  // Don't send rejected URLs, credentials and local paths to the search provider.
  if (!value || /[:：/\\@?#=&\x00-\x1f]/.test(value) || /^[.\d]+$/.test(value) ||
      /^(?:localhost\b|127\.|www\.)/i.test(value)) return null;
  const search = new URL('https://cn.bing.com/search');
  search.searchParams.set('q', value);
  return search;
}

export function previewLabel(url: URL): string {
  const route = url.hash.startsWith('#/') ? url.hash.slice(1).split('?')[0] : url.pathname;
  const page = route.split('/').filter(Boolean).pop();
  if (!page) return url.host;
  let name = page;
  try { name = decodeURIComponent(page); } catch { /* keep the original path */ }
  return name + ' · ' + (url.port || url.hostname);
}

/** Only suggest origins, never echo query strings or fragments from logs. */
export function localOrigins(text: string, host: Location | URL = location): URL[] {
  const matches = text.match(/(?<![\w.@/-])(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}(?![\w@])/gi) || [];
  const urls: URL[] = [];
  for (const match of matches) {
    const url = previewAddress(match, host);
    if (url) urls.push(url);
  }
  return urls;
}

/** Read links from the active conversation only. Do not probe ports or start a service. */
export function suggestedApps(messages: HTMLElement | null): URL[] {
  if (!messages) return [];
  const found = new Map<string, URL>();
  for (const item of Array.from(messages.querySelectorAll<HTMLAnchorElement | HTMLElement>('a[href], code, pre')).reverse()) {
    const urls = item instanceof HTMLAnchorElement ? [previewAddress(item.href)]
      : localOrigins(item.textContent?.slice(-4096) || '');
    for (const url of urls) {
      if (url && !found.has(url.origin)) found.set(url.origin, new URL(url.origin));
      if (found.size === 5) return [...found.values()];
    }
  }
  return [...found.values()];
}
