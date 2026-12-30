/** Links from untrusted text must be absolute and must not carry URL credentials. */
export function httpLink(raw: string): URL | null {
  if (!/^https?:\/\/[^/]/i.test(raw) || /[\u0000-\u0020<>"\\]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (!url.hostname || url.username || url.password || url.port === '0') return null;
    return url;
  } catch {
    return null;
  }
}

// In prose, be conservative about missing schemes. A dotted identifier or a
// filename in a coding conversation is much more common than a bare domain.
const start = /(?<![a-z0-9_@./\\+-])(?:https?:\/\/|(?:localhost|127\.0\.0\.1|\[::1\]):(?=\d)|(?:(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|edu|gov|info|biz|io|ai|app|dev|tech|cloud|online|site|xyz|me|co|cn|hk|tw|uk|us|ca|au|jp|kr|de|fr|ru|in|tv|to|top|store|live|design|tools|wiki|blog|gg|pro|link|news|space|work)|www\.[a-z0-9.-]+\.[a-z]{2,63})(?![a-z0-9_-]|\.[a-z0-9]))/gi;

export function* webLinks(text: string) {
  const candidates = new RegExp(start);
  let match: RegExpExecArray | null;
  while ((match = candidates.exec(text))) {
    const index = match.index;
    let end = candidates.lastIndex;
    const absolute = /^https?:/i.test(match[0]);
    const local = match[0].endsWith(':');
    if (absolute || local || /[/:?#]/.test(text[end] || '')) {
      let parens = 0;
      let brackets = 0;
      for (; end < text.length; end++) {
        const c = text[end];
        if (/[\s<>"'\x60\\，。、；：！？（）【】《》「」『』“”‘’]/.test(c)) break;
        if (c === '(') parens++;
        if (c === ')' && --parens < 0) break;
        if (c === '[') brackets++;
        if (c === ']' && --brackets < 0) break;
      }
      candidates.lastIndex = end;
      while (end > index && /[.,;:!?*~]/.test(text[end - 1])) end--;
    }
    const label = text.slice(index, end);
    const href = absolute ? label : (local ? 'http://' : 'https://') + label;
    if (httpLink(href)) yield { index, end, label, href };
  }
}
