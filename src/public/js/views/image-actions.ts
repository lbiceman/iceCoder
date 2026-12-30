import { t } from '../i18n.ts';
import { mark } from '../views/workspace-icons.ts';

export function imageButton(icon: Parameters<typeof mark>[1], label: string, run: () => void) {
  const button = document.createElement('button');
  button.type = 'button';
  mark(button, icon, label);
  button.onclick = run;
  return button;
}

let notice: HTMLElement | undefined;
function notify(message: string) {
  notice?.remove();
  const status = document.createElement('div');
  status.className = 'image-action-status';
  status.setAttribute('role', 'status');
  status.textContent = message;
  document.body.append(status);
  notice = status;
  setTimeout(() => status.remove(), 2600);
}

const formats = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif'],
  ['image/avif', 'avif'], ['image/bmp', 'bmp'], ['image/x-icon', 'ico'],
]);

async function original(src: string) {
  const result = await fetch(src, { referrerPolicy: 'no-referrer' });
  if (!result.ok) throw new Error('Image unavailable');
  return result.blob();
}

// Use natural pixels, never the scaled preview or a screenshot of the page.
async function png(img: HTMLImageElement) {
  const src = img.currentSrc || img.src;
  let source: HTMLImageElement | ImageBitmap = img;
  const url = new URL(src, location.href);
  if (url.protocol.startsWith('http') && url.origin !== location.origin) {
    source = await createImageBitmap(await original(src));
  } else {
    await img.decode();
    if (src !== (img.currentSrc || img.src)) throw new Error('Image changed');
  }
  const canvas = document.createElement('canvas');
  canvas.width = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
  canvas.height = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas unavailable');
  ctx.drawImage(source, 0, 0);
  if (source instanceof ImageBitmap) source.close();
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(), 'image/png'));
}

export async function copyImage(img: HTMLImageElement) {
  try {
    if (!navigator.clipboard?.write || !window.ClipboardItem) throw new Error('Clipboard unavailable');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png(img) })]);
    notify(t('image.copied'));
  } catch { notify(t('image.copyFailed')); }
}

export async function downloadImage(img: HTMLImageElement) {
  try {
    const src = img.currentSrc || img.src;
    const filename = img.dataset.filename;
    let blob = await original(src);
    // Never save a server error page or executable markup with a trusted name.
    if (!formats.has(blob.type)) blob = await png(img);
    const path = /^https?:/i.test(src) ? new URL(src).pathname.split('/').pop() : '';
    const name = filename || (path && /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(path) ? decodeURIComponent(path) : '');
    const base = name.replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 120);
    const link = document.createElement('a');
    link.download = (base || 'iceCoder-' + Date.now()) + '.' + formats.get(blob.type);
    link.href = URL.createObjectURL(blob);
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  } catch { notify(t('image.downloadFailed')); }
}

let closeMenu: ((restore?: boolean) => void) | undefined;
export function dismissImageMenu() { closeMenu?.(); }

export function imageMenu(e: MouseEvent, img: HTMLImageElement, preview?: () => void) {
  e.preventDefault();
  e.stopPropagation();
  dismissImageMenu();
  const menu = document.createElement('div');
  menu.className = 'image-action-menu';
  menu.setAttribute('role', 'menu');
  menu.ariaLabel = t('image.actions');
  const previous = document.activeElement as HTMLElement;
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  function close(restore = true) {
    controller.abort();
    menu.remove();
    closeMenu = undefined;
    if (restore && previous?.isConnected) previous.focus({ preventScroll: true });
  }
  closeMenu = close;
  function item(icon: Parameters<typeof mark>[1], title: string, run: () => void) {
    const button = imageButton(icon, title, () => { close(); run(); });
    button.setAttribute('role', 'menuitem');
    button.append(title);
    menu.append(button);
  }
  if (preview) item('maximize', t('chat.preview'), preview);
  item('copy', t('image.copy'), () => copyImage(img));
  item('download', t('image.download'), () => downloadImage(img));
  document.body.append(menu);
  const offset = document.querySelector('.window-caption')?.getBoundingClientRect().bottom || 0;
  const bounds = img.getBoundingClientRect();
  const x = e.clientX || bounds.left;
  const y = e.clientY || bounds.top;
  menu.style.left = Math.max(6, Math.min(x, innerWidth - menu.offsetWidth - 6)) + 'px';
  menu.style.top = Math.max(offset + 6, Math.min(y, innerHeight - menu.offsetHeight - 6)) + 'px';
  const items = Array.from(menu.querySelectorAll('button'));
  items[0].focus({ preventScroll: true });
  document.addEventListener('pointerdown', event => {
    if (!menu.contains(event.target as Node)) close(false);
  }, options);
  document.addEventListener('keydown', event => {
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === 'Escape' || event.key === 'Tab') close();
    else if (event.key === 'ArrowDown') items[(index + 1) % items.length].focus();
    else if (event.key === 'ArrowUp') items[(index + items.length - 1) % items.length].focus();
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, options);
  window.addEventListener('blur', () => close(false), { signal: controller.signal });
  window.addEventListener('resize', () => close(), options);
  document.addEventListener('wheel', () => close(), options);
}
