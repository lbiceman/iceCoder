/**
 * 助手气泡的轻量 Markdown。
 * 只覆盖标题、列表、任务列表、引用、表格、围栏代码、行内代码、粗体、斜体、删除线、链接。
 * 没有可渲染结构，或解析抛错时返回 null，调用方按原文显示。
 */

/* exported ChatMarkdown, renderChatMarkdown */

import { sourceLocation } from './models/source-location.ts';
import { httpLink, webLinks } from './models/web-links.ts';

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function matchFenceOpen(line) {
  const m = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line);
  if (!m) return null;
  const marker = m[2];
  const rest = m[3];
  if (rest.indexOf(marker.charAt(0)) !== -1) return null;
  const token = (rest.trim().split(/\s+/)[0] || '');
  return { marker: marker, lang: token };
}

function matchFenceClose(line, marker) {
  const m = /^( {0,3})(`{3,}|~{3,})\s*$/.exec(line);
  if (!m) return false;
  return m[2].charAt(0) === marker.charAt(0) && m[2].length >= marker.length;
}

function sanitizeLang(lang) {
  if (!lang) return '';
  return String(lang).replace(/[^A-Za-z0-9_+#.-]/g, '').slice(0, 32);
}

function matchHeading(line) {
  const m = /^ {0,3}(#{1,6})\s+(\S.*)$/.exec(line);
  if (!m) return null;
  return { level: m[1].length, text: m[2].trim() };
}

function isHr(line) {
  return /^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

function isQuote(line) {
  return /^ {0,3}>/.test(line);
}

function quoteText(line) {
  return line.replace(/^ {0,3}>\s?/, '');
}

function parseListItem(line) {
  const m = /^ {0,3}([-*+]|\d+[.)])\s+(\S.*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const ordered = /^\d/.test(marker);
  let start = 1;
  if (ordered) {
    start = parseInt(marker, 10);
    if (!isFinite(start) || start < 0 || start > 9999) return null;
  }
  return { ordered: ordered, start: start, text: m[2] };
}

function parseTask(text) {
  const m = /^\[([ xX])\]\s+(\S.*)$/.exec(text);
  if (!m) return null;
  return { done: m[1] !== ' ', text: m[2] };
}

function renderListItem(item) {
  const task = parseTask(item.text);
  if (!task) return '<li>' + renderInline(item.text).html + '</li>';
  const box = '<input type="checkbox" disabled' + (task.done ? ' checked' : '') + '>';
  const cls = task.done ? 'md-task is-done' : 'md-task';
  return '<li class="' + cls + '">' + box + renderInline(task.text).html + '</li>';
}

function isStructural(line) {
  return !!(matchFenceOpen(line) || matchHeading(line) || isHr(line) || isQuote(line) || parseListItem(line));
}

function splitRow(line) {
  const trimmed = String(line || '').trim();
  if (trimmed.indexOf('|') === -1) return null;
  let body = trimmed;
  const hadLeading = body.charAt(0) === '|';
  const hadTrailing = body.charAt(body.length - 1) === '|';
  if (hadLeading) body = body.slice(1);
  if (hadTrailing && body.length) body = body.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < body.length; i++) {
    if (body.charAt(i) === '\\' && body.charAt(i + 1) === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (body.charAt(i) === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += body.charAt(i);
  }
  cells.push(cur.trim());
  if (cells.length < 2 && !(hadLeading && hadTrailing)) return null;
  return cells;
}

function parseAlignments(cells) {
  if (!cells || !cells.length) return null;
  const aligns = [];
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i].replace(/\s/g, '');
    if (!/^:?-+:?$/.test(cell) || cell.replace(/:/g, '').length < 3) return null;
    const left = cell.charAt(0) === ':';
    const right = cell.charAt(cell.length - 1) === ':';
    if (left && right) aligns.push('center');
    else if (right) aligns.push('right');
    else if (left) aligns.push('left');
    else aligns.push('');
  }
  return aligns;
}

function isTableStart(lines, index) {
  if (!lines || index < 0 || index + 1 >= lines.length) return false;
  const header = splitRow(lines[index]);
  if (!header || parseAlignments(header)) return false;
  const sep = splitRow(lines[index + 1]);
  if (!sep || sep.length !== header.length) return false;
  return !!parseAlignments(sep);
}

function fitRow(cells, count) {
  const row = cells.slice(0, count);
  while (row.length < count) row.push('');
  return row;
}

function renderTableCell(tag, text, align) {
  const inline = renderInline(text);
  const style = align ? ' style="text-align:' + align + '"' : '';
  return '<' + tag + style + '>' + inline.html + '</' + tag + '>';
}

function renderTable(lines, index) {
  const header = splitRow(lines[index]);
  const aligns = parseAlignments(splitRow(lines[index + 1]));
  const count = header.length;
  let i = index + 2;
  const body = [];
  while (i < lines.length && lines[i].trim()) {
    const row = splitRow(lines[i]);
    if (!row || parseAlignments(row)) break;
    body.push(fitRow(row, count));
    i++;
  }
  let html = '<div class="md-table-wrap"><table class="md-table"><thead><tr>';
  const head = fitRow(header, count);
  for (let c = 0; c < count; c++) {
    html += renderTableCell('th', head[c], aligns[c] || '');
  }
  html += '</tr></thead>';
  if (body.length) {
    html += '<tbody>';
    for (let r = 0; r < body.length; r++) {
      html += '<tr>';
      for (let c = 0; c < count; c++) {
        html += renderTableCell('td', body[r][c], aligns[c] || '');
      }
      html += '</tr>';
    }
    html += '</tbody>';
  }
  html += '</table></div>';
  return { html: html, next: i };
}

function matchLink(text, index) {
  if (text.charAt(index) !== '[') return null;
  const labelEnd = text.indexOf(']', index + 1);
  if (labelEnd < 0 || text.charAt(labelEnd + 1) !== '(') return null;
  const label = text.slice(index + 1, labelEnd);
  if (!label) return null;
  let urlEnd = labelEnd + 2;
  let depth = 1;
  while (urlEnd < text.length) {
    if (text[urlEnd] === '(') depth++;
    if (text[urlEnd] === ')' && --depth === 0) break;
    urlEnd++;
  }
  if (depth) return null;
  const raw = text.slice(labelEnd + 2, urlEnd).trim();
  if (/[\s<>"']/.test(raw)) return null;
  if (/^mailto:/i.test(raw) || httpLink(raw)) return { label, url: raw, end: urlEnd + 1 };
  const link = webLinks(raw).next().value;
  if (link && link.index === 0 && link.end === raw.length) return { label, url: link.href, end: urlEnd + 1 };
  return null;
}

function linkHtml(url, label) {
  return '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">'
    + escapeHtml(label) + '</a>';
}

// User and system messages retain their exact text, including Markdown syntax.
function textLinks(text: string) {
  let html = '';
  let offset = 0;
  for (const link of webLinks(text)) {
    html += escapeHtml(text.slice(offset, link.index)) + linkHtml(link.href, link.label);
    offset = link.end;
  }
  return offset ? html + escapeHtml(text.slice(offset)) : null;
}

function sourceButton(value) {
  return '<button type="button" class="msg-source-link"><code>' + escapeHtml(value) + '</code></button>';
}

// Scan plain prose only. Markdown links, inline code, URLs and fences have their own renderers.
function renderSourceReferences(text) {
  if (!text.includes(':') && !/#L/i.test(text)) return null;
  let html = '';
  let start = 0;
  for (const token of text.matchAll(/[^\s()（）【】「」“”。，、！？：；,;]+/gu)) {
    const value = token[0].replace(/[.!?]$/, '');
    if (!sourceLocation(value)) continue;
    html += escapeHtml(text.slice(start, token.index)) + sourceButton(value);
    start = token.index + value.length;
  }
  return start ? html + escapeHtml(text.slice(start)) : null;
}

function renderInline(text, nested = false) {
  const links = webLinks(text);
  let bare = links.next().value;
  let html = '';
  let formatted = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    while (bare && bare.index < i) bare = links.next().value;
    if (bare && bare.index === i) {
      html += linkHtml(bare.href, bare.label);
      formatted = true;
      i = bare.end;
      continue;
    }
    if (text.charAt(i) === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        const value = text.slice(i + 1, end);
        const link = webLinks(value).next().value;
        if (link && link.index === 0 && link.end === value.length) {
          html += '<code>' + linkHtml(link.href, value) + '</code>';
        } else {
          html += sourceLocation(value) ? sourceButton(value) : '<code>' + escapeHtml(value) + '</code>';
        }
        formatted = true;
        i = end + 1;
        continue;
      }
    }
    if (!nested && text.startsWith('**', i)) {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        html += '<strong>' + renderInline(text.slice(i + 2, end), true).html + '</strong>';
        formatted = true;
        i = end + 2;
        continue;
      }
    }
    if (!nested && text.startsWith('~~', i)) {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        html += '<del>' + renderInline(text.slice(i + 2, end), true).html + '</del>';
        formatted = true;
        i = end + 2;
        continue;
      }
    }
    if (text.charAt(i) === '[') {
      const link = matchLink(text, i);
      if (link) {
        html += linkHtml(link.url, link.label);
        formatted = true;
        i = link.end;
        continue;
      }
    }

    const next = text.charAt(i + 1);
    if (!nested && text.charAt(i) === '*' && next && next !== '*' && next !== ' ' && next !== '\t') {
      let end = -1;
      for (let j = i + 2; j < n; j++) {
        const ch = text.charAt(j);
        if (ch !== '*') continue;
        const prev = text.charAt(j - 1);
        const after = text.charAt(j + 1);
        if (after === '*' || prev === '*' || prev === ' ' || prev === '\t') continue;
        end = j;
        break;
      }
      if (end > i + 1) {
        html += '<em>' + renderInline(text.slice(i + 1, end), true).html + '</em>';
        formatted = true;
        i = end + 1;
        continue;
      }
    }
    let j = i + 1;
    while (j < n) {
      const ch = text.charAt(j);
      if (ch === '`' || ch === '*' || ch === '[' || ch === '~') break;
      if (bare && bare.index === j) break;
      j++;
    }
    const plain = text.slice(i, j);
    const linked = renderSourceReferences(plain);
    if (linked) formatted = true;
    html += linked ?? escapeHtml(plain);
    i = j;
  }
  return { html: html, formatted: formatted };
}

function renderBlocks(src) {
  const lines = src.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const parts = [];
  let formatted = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    const fence = matchFenceOpen(line);
    if (fence) {
      const body = [];
      i++;
      while (i < lines.length && !matchFenceClose(lines[i], fence.marker)) {
        body.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const lang = sanitizeLang(fence.lang);
      const label = lang ? '<span class="md-code-lang">' + escapeHtml(lang) + '</span>' : '';
      parts.push('<pre class="md-code">' + label + '<code>' + escapeHtml(body.join('\n')) + '</code></pre>');
      formatted = true;
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      const inline = renderInline(heading.text);
      parts.push('<h' + heading.level + '>' + inline.html + '</h' + heading.level + '>');
      formatted = true;
      i++;
      continue;
    }

    if (isHr(line)) {
      parts.push('<hr>');
      formatted = true;
      i++;
      continue;
    }

    if (isQuote(line)) {
      const quoted = [];
      while (i < lines.length && isQuote(lines[i])) {
        quoted.push(renderInline(quoteText(lines[i])).html);
        i++;
      }
      parts.push('<blockquote>' + quoted.join('<br>') + '</blockquote>');
      formatted = true;
      continue;
    }

    if (isTableStart(lines, i)) {
      const table = renderTable(lines, i);
      parts.push(table.html);
      formatted = true;
      i = table.next;
      continue;
    }

    const firstItem = parseListItem(line);
    if (firstItem) {
      const ordered = firstItem.ordered;
      const items = [];
      const start = firstItem.start;
      while (i < lines.length) {
        const item = parseListItem(lines[i]);
        if (!item || item.ordered !== ordered) break;
        items.push(renderListItem(item));
        i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      const startAttr = ordered && start > 1 ? ' start="' + start + '"' : '';
      parts.push('<' + tag + startAttr + '>' + items.join('') + '</' + tag + '>');
      formatted = true;
      continue;
    }

    const para = [];
    let paraFormatted = false;
    while (i < lines.length && lines[i].trim() && !isStructural(lines[i]) && !isTableStart(lines, i)) {
      const inline = renderInline(lines[i]);
      if (inline.formatted) paraFormatted = true;
      para.push(inline.html);
      i++;
    }
    if (!para.length) {
      parts.push('<p>' + escapeHtml(line) + '</p>');
      i++;
      continue;
    }
    parts.push('<p>' + para.join('<br>') + '</p>');
    if (paraFormatted) formatted = true;
  }
  if (!formatted) return null;
  return parts.join('');
}

export function renderChatMarkdown(src) {
  if (typeof src !== 'string' || !src) return null;
  try {
    return renderBlocks(src);
  } catch (_err) {
    return null;
  }
}

export const ChatMarkdown = {
  render: renderChatMarkdown,
  textLinks,
};

if (typeof window !== 'undefined') {
  window.ChatMarkdown = ChatMarkdown;
}
