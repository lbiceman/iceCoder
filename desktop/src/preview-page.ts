/// <reference lib="dom" />
import type { WebContents } from 'electron';

type Step = { action: string; ref?: string; text?: string; direction?: string };

// This function runs in an isolated world of the guest, not the app renderer.
// Only JSON data crosses the boundary. Neither callers nor sites supply code.
function interact({ action, ref, text, direction }: Step, key: string) {
  const state = globalThis as typeof globalThis & {
    refs?: Map<string, { node: HTMLElement; name: string; href: string | null }>;
    fills?: WeakMap<HTMLElement, string>;
  };
  const value = (el: HTMLElement) => el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ||
    el instanceof HTMLInputElement ? el.value : el.textContent;
  const label = (el: HTMLElement) => (el.getAttribute('aria-label') || el.getAttribute('placeholder') ||
    (!el.isContentEditable && el.innerText) || el.title || el.getAttribute('name') || el.id || '').trim().slice(0, 100);
  const visible = (el: HTMLElement) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && rect.top < innerHeight && rect.bottom > 0 &&
      rect.right > 0 && rect.left < innerWidth && el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  };
  const restricted = (el: HTMLElement) => el.matches(
    ':disabled, [aria-disabled=true], [readonly], input[type=password], input[type=file], input[type=hidden], ' +
    '[autocomplete*=password], [autocomplete*=cc-], [autocomplete*=one-time-code]');
  if (action === 'scroll') {
    scrollBy({ top: (direction === 'up' ? -1 : 1) * innerHeight * 0.8, behavior: 'instant' });
    return { scrollY };
  }
  if (action === 'snapshot') {
    const controls: { ref: string; tag: string; name: string; matchesLastFill?: boolean }[] = [];
    state.refs = new Map();
    const nodes = document.querySelectorAll<HTMLElement>(
      'a[href],button,input,textarea,select,[role=button],[role=link],[contenteditable=true]');
    for (const node of Array.from(nodes)) {
      if (restricted(node) || !visible(node)) continue;
      const id = key + '-' + controls.length;
      const name = label(node);
      state.refs.set(id, { node, name, href: node.getAttribute('href') });
      const tag = node.getAttribute('role') || node.getAttribute('type') || node.localName;
      // Compare in the isolated world. A fresh ref alone says nothing about
      // the field, and neither its old nor its current value belongs in history.
      const last = state.fills?.get(node);
      const matchesLastFill = last === undefined ? undefined : value(node) === last;
      controls.push({ ref: id, tag, name, matchesLastFill });
      if (controls.length === 40) break;
    }
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let content = '';
    for (let n = walker.nextNode(), i = 0; n && i < 8000 && content.length < 3000; n = walker.nextNode(), i++) {
      const el = n.parentElement;
      if (!el || el.isContentEditable || el.matches('script,style,textarea,option,noscript') || !n.textContent?.trim() || !visible(el)) continue;
      content += n.textContent.trim().slice(0, 3000) + '\n';
    }
    return { title: document.title.slice(0, 160), controls, text: content.slice(0, 3000) };
  }
  const saved = ref && state.refs?.get(ref);
  if (!saved || !saved.node.isConnected || !visible(saved.node) || restricted(saved.node) ||
      saved.name !== label(saved.node) || saved.href !== saved.node.getAttribute('href')) return { error: 'Stale or unavailable control. Take another snapshot.' };
  const el = saved.node;
  if (action === 'click') {
    state.refs?.clear();
    el.click();
  } else if (action === 'fill' && typeof text === 'string') {
    const original = value(el);
    let expected = text;
    if (el instanceof HTMLSelectElement) {
      const option = Array.from(el.options).find(o => o.value === text || o.label === text);
      if (!option) return { error: 'No matching option.' };
      expected = option.value;
      if (original !== expected) el.value = expected;
    } else if (el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement &&
      ['text', 'search', 'email', 'tel', 'url', 'number'].includes(el.type))) {
      el.focus();
      if (original !== text) el.value = text;
      if (el.value !== text) return { error: 'Input rejected the value.', uncertain: true };
    } else if (el.isContentEditable) {
      el.focus();
      if (original !== text) el.textContent = text;
    } else return { error: 'Control does not support text input.' };
    if (original !== expected) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    if (!el.isConnected || value(el) !== expected) {
      return {error:'Field changed during input. Inspect with snapshot.', uncertain:true};
    }
    (state.fills ??= new WeakMap()).set(el, expected);
    return { filled:true, changed:original !== expected, control:saved.name,
      verified:'The original input was applied and verified. [redacted] only masks history. Continue without refilling.' };
  } else if (action === 'submit') {
    const form = el.closest('form');
    if (!form || !form.checkValidity()) return { error: 'No valid form at this control.' };
    state.refs?.clear();
    form.requestSubmit();
  } else return { error: 'Unsupported action.' };
  return { dispatched: action, control: saved.name,
    verify: 'Inspect the result with snapshot. Dispatch does not confirm business success.' };
}

let counter = 0;
export async function interactWithPage(page: WebContents, request: Step) {
  const { action, ref, text, direction } = request;
  const payload = JSON.stringify({ action, ref, text, direction });
  const key = JSON.stringify((++counter).toString(36));
  const result = await page.executeJavaScriptInIsolatedWorld(1001, [{
    code: '(' + interact.toString() + ')(' + payload + ',' + key + ')',
  }], action === 'click' || action === 'submit');
  if (!result) throw new Error('Page changed during interaction. Check the current state.');
  return result;
}
