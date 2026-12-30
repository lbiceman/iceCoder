import { t } from './i18n.ts';
import { copyImage, dismissImageMenu, downloadImage, imageButton, imageMenu } from './views/image-actions.ts';
import { imageZoom } from './views/image-zoom.ts';

const thumbs = 'img.msg-image-thumb, img.chat-task-queue-thumb, img.pending-image-thumb, .msg-content img, .todo-shot img';
const group = '.msg-images, .chat-task-queue-thumbs, .msg-content';
const safe = (src: string) => /^(?:data:image\/|https?:\/\/|blob:|\/api\/)/i.test(src);
type Picture = { src: string; alt: string; filename?: string };
function picture(img: HTMLImageElement): Picture {
  return { src: img.currentSrc || img.src, alt: img.alt, filename: img.dataset.filename };
}

let dismiss: (() => void) | undefined;
function close() {
  dismissImageMenu();
  dismiss?.();
}

function open(src: string, alt = '', gallery: Picture[] = [{ src, alt }], index = 0) {
  if (!safe(src)) return;
  close();
  const previous = document.activeElement as HTMLElement;
  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay image-preview-overlay visible';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.ariaLabel = t('chat.preview');
  const frame = document.createElement('div');
  frame.className = 'image-preview-frame';
  const img = document.createElement('img');
  img.className = 'image-preview-full';
  img.draggable = false;
  img.referrerPolicy = 'no-referrer';
  const error = document.createElement('span');
  error.className = 'image-preview-error';
  error.textContent = t('image.unavailable');
  const exit = imageButton('close', t('chat.closePreview'), close);
  exit.className = 'image-preview-close';
  frame.append(img, error, exit);
  const bar = document.createElement('div');
  bar.className = 'image-preview-bar';
  bar.setAttribute('role', 'group');
  bar.ariaLabel = t('image.actions');
  const count = document.createElement('span');
  if (gallery.length > 1) {
    bar.append(imageButton('previous', t('image.previous'), () => show(index - 1)), count,
      imageButton('next', t('image.next'), () => show(index + 1)));
  }
  const zoom = imageZoom(overlay, img, bar);
  const copy = imageButton('copy', t('image.copy'), () => copyImage(img));
  const download = imageButton('download', t('image.download'), () => downloadImage(img));
  bar.append(copy, download);
  overlay.append(frame, bar);
  function show(next: number) {
    index = (next + gallery.length) % gallery.length;
    const item = gallery[index];
    count.textContent = (index + 1) + ' / ' + gallery.length;
    error.hidden = true;
    img.hidden = false;
    img.alt = item.alt || t('chat.previewAlt');
    img.dataset.filename = item.filename || '';
    img.src = item.src;
    zoom.reset();
  }
  img.onload = zoom.reset;
  img.onerror = () => {
    img.hidden = true;
    error.hidden = false;
    zoom.reset();
  };
  overlay.onclick = event => {
    if (event.target === overlay || event.target === frame) close();
  };
  function keydown(e: KeyboardEvent) {
    if (e.isComposing || document.querySelector('.image-action-menu')) return;
    const key = e.key.toLowerCase();
    if (key === 'escape') close();
    else if (key === '+' || key === '=') zoom.zoom(1.25);
    else if (key === '-') zoom.zoom(1 / 1.25);
    else if (key === '0') zoom.reset();
    else if (key === 'arrowleft' && gallery.length > 1) show(index - 1);
    else if (key === 'arrowright' && gallery.length > 1) show(index + 1);
    else if ((e.ctrlKey || e.metaKey) && key === 'c') copy.click();
    else if ((e.ctrlKey || e.metaKey) && key === 's') download.click();
    else if (key === 'tab') {
      const buttons = Array.from(overlay.querySelectorAll<HTMLButtonElement>('button:enabled'));
      const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(i + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
    } else return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  dismiss = () => {
    dismiss = undefined;
    document.removeEventListener('keydown', keydown, true);
    window.removeEventListener('resize', zoom.draw);
    overlay.remove();
    if (previous?.isConnected) previous.focus({ preventScroll: true });
  };
  document.body.append(overlay);
  show(index);
  document.addEventListener('keydown', keydown, true);
  window.addEventListener('resize', zoom.draw);
  exit.focus({ preventScroll: true });
}

function preview(img: HTMLImageElement) {
  const container = img.closest(group) || img.closest('.pending-image-item')?.parentElement;
  const list = container ? Array.from(container.querySelectorAll<HTMLImageElement>(thumbs))
    .filter(item => safe(picture(item).src)) : [img];
  const index = list.indexOf(img);
  if (index >= 0) open(picture(img).src, img.alt, list.map(picture), index);
}
function target(e: Event) {
  if (!(e.target instanceof Element)) return;
  const img = e.target.matches(thumbs) ? e.target as HTMLImageElement
    : e.target.closest('.todo-shot')?.querySelector('img');
  if (img && safe(picture(img).src)) return img;
}
function activate(e: MouseEvent | KeyboardEvent) {
  const img = target(e);
  if (!img) return;
  e.preventDefault();
  e.stopPropagation();
  preview(img);
}
let bound = false;
function bind() {
  if (bound) return;
  bound = true;
  document.addEventListener('click', activate, true);
  document.addEventListener('keydown', e => {
    if ((e.key === 'Enter' || e.key === ' ') && !e.repeat && !e.isComposing) activate(e);
  }, true);
  document.addEventListener('contextmenu', e => {
    const img = target(e);
    if (img) imageMenu(e, img, () => preview(img));
    else if (e.target instanceof HTMLImageElement && e.target.matches('.image-preview-full')) imageMenu(e, e.target);
  }, true);
  window.addEventListener('hashchange', close);
}
export const ChatImagePreview = {
  bind, close,
  open: (src: string, alt = '', filename?: string) => open(src, alt, [{src, alt, filename}]),
};
window.ChatImagePreview = ChatImagePreview;
bind();
