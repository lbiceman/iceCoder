import { t } from '../i18n.ts';
import { imageButton } from '../views/image-actions.ts';

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

export function imageZoom(overlay: HTMLElement, img: HTMLImageElement, bar: HTMLElement, open?: () => void) {
  const inline = !!open;
  let scale = 1;
  let x = 0;
  let y = 0;
  const percent = document.createElement('button');
  percent.type = 'button';
  percent.className = 'image-zoom-percent';
  percent.title = percent.ariaLabel = t('image.original');
  const out = imageButton('minus', t('image.out'), () => zoom(1 / 1.25));
  const more = imageButton('add', t('image.in'), () => zoom(1.25));
  const fit = imageButton('restore', t('image.fit'), reset);
  bar.append(out, percent, more, fit);
  const ratio = () => img.clientWidth ? img.naturalWidth / img.clientWidth : 1;
  const max = () => Math.max(8, ratio() * 2);
  function draw() {
    const width = img.clientWidth * scale;
    const height = img.clientHeight * scale;
    x = clamp(x, Math.max(0, (width - overlay.clientWidth + (inline ? 0 : 48)) / 2));
    y = clamp(y, Math.max(0, (height - overlay.clientHeight + (inline ? 0 : 160)) / 2));
    img.style.transform = `translate3d(${x}px,${y}px,0) scale(${scale})`;
    overlay.classList.toggle('is-zoomed', scale > 1);
    out.disabled = scale <= 0.1;
    more.disabled = scale >= max();
    percent.textContent = Math.max(1, Math.round(scale * 100 / ratio())) + '%';
  }
  function zoom(by: number, px = 0, py = 0) {
    if (!img.naturalWidth) return;
    const next = Math.min(max(), Math.max(0.1, scale * by));
    x = px - (px - x) * next / scale;
    y = py - (py - y) * next / scale;
    scale = next;
    draw();
  }
  function reset() {
    x = y = 0;
    scale = 1;
    draw();
  }
  percent.onclick = () => { reset(); zoom(ratio()); };
  if (!inline) img.ondblclick = event => {
    if (scale !== 1) return reset();
    const rect = img.getBoundingClientRect();
    zoom(Math.max(2, ratio()), event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
  };
  overlay.addEventListener('wheel', event => {
    event.preventDefault();
    if (!event.deltaY) return;
    const frame = overlay.getBoundingClientRect();
    const delta = event.deltaY * (event.deltaMode === 0 ? 1 : 40);
    zoom(Math.exp(-clamp(delta, 120) * 0.002), event.clientX - frame.left - frame.width / 2,
      event.clientY - frame.top - frame.height / 2);
  }, { passive: false });
  const pointers = new Map<number, PointerEvent>();
  let start: PointerEvent;
  let moved = false;
  if (open) img.onclick = () => { if (!moved) open(); };
  img.onpointerdown = event => {
    if (event.button !== 0 || pointers.size >= 2) return;
    start = event;
    moved = pointers.size > 0;
    img.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, event);
    img.classList.add('is-dragging');
  };
  img.onpointermove = event => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 4) moved = true;
    const second = Array.from(pointers.values()).find(p => p !== previous);
    pointers.set(event.pointerId, event);
    if (second) {
      const distance = (p: PointerEvent) => Math.hypot(p.clientX - second.clientX, p.clientY - second.clientY);
      if (distance(previous) > 1) zoom(distance(event) / distance(previous));
    } else {
      x += event.clientX - previous.clientX;
      y += event.clientY - previous.clientY;
      draw();
    }
  };
  img.onlostpointercapture = event => {
    pointers.delete(event.pointerId);
    if (!pointers.size) img.classList.remove('is-dragging');
  };
  return { reset, zoom, draw };
}
