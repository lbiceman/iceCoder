const positionKey = 'ice-session-pet-position';
const clamp = (n, lo, hi) => Math.max(lo, Math.min(n, hi));

/** Keep the saved location independent of temporary split-pane or keyboard resizes. */
export function positionPet(root, canvas, walk, open) {
  const bubble = root.querySelector('.pet-bubble');
  const chat = root.closest('.chat-main');
  const composer = chat?.querySelector('.chat-input-area');
  const events = new AbortController();
  const options = {signal:events.signal};
  let drag;
  let placed;
  let lastDrag = -Infinity;
  let layoutFrame = 0;
  try {
    const pos = JSON.parse(localStorage.getItem(positionKey));
    if (Number.isFinite(pos?.left) && Number.isFinite(pos?.top)) placed = pos;
  } catch { /* Private mode */ }

  function bounds() {
    const viewport = window.visualViewport;
    const area = chat?.getBoundingClientRect();
    const nav = document.getElementById('top-nav')?.getBoundingClientRect();
    const top = Math.max(viewport?.offsetTop || 0, nav?.bottom || 0, area?.top || 0);
    const bottom = Math.min(composer?.getBoundingClientRect().top || Infinity,
      viewport ? viewport.offsetTop+viewport.height : window.innerHeight);
    const left = area?.left ?? 0;
    const right = area?.right ?? window.innerWidth;
    return {left,top,right,bottom};
  }

  function layout() {
    const rect = root.getBoundingClientRect();
    if (!rect.width) return;
    const area = bounds();
    let {left,top} = rect;
    if (placed) {
      left = clamp(placed.left, area.left+2, area.right-rect.width-2);
      top = clamp(placed.top, area.top+4, area.bottom-rect.height-3);
      root.classList.add('session-pet-indicator--placed');
      root.style.left = Math.round(left)+'px';
      root.style.top = Math.round(top)+'px';
    }
    if (!bubble?.textContent) return;
    bubble.style.maxWidth = Math.min(280,Math.max(80,area.right-area.left-16))+'px';
    const half = bubble.offsetWidth/2;
    const center = left + rect.width/2;
    const offset = clamp(center,area.left+half+6,area.right-half-6)-center;
    bubble.style.left = (rect.width/2+offset)+'px';
    bubble.classList.toggle('pet-below', top-area.top < bubble.offsetHeight+9);
  }
  function schedule() {
    if (layoutFrame) return;
    layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; layout(); });
  }
  function save() {
    try {
      if (placed) localStorage.setItem(positionKey,JSON.stringify(placed));
      else localStorage.removeItem(positionKey);
    } catch { /* Use this window's position only. */ }
  }
  function finish(e) {
    if (!drag || (e?.pointerId != null && e.pointerId !== drag.id)) return;
    const {id,moving} = drag;
    drag = null;
    if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
    if (moving) {
      canvas.classList.remove('pet-dragging');
      lastDrag = performance.now();
      walk(0);
      layout();
      const rect = root.getBoundingClientRect();
      placed = {left:rect.left,top:rect.top};
      save();
    }
  }
  canvas.addEventListener('pointerdown', e => {
    if (drag || e.button !== 0 || !e.isPrimary) return;
    const {left,top} = root.getBoundingClientRect();
    drag = { id:e.pointerId, x:e.clientX, y:e.clientY, prev:e.clientX, dir:1, left, top };
    canvas.setPointerCapture(e.pointerId);
    e.preventDefault();
  },options);
  canvas.addEventListener('pointermove', e => {
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX-drag.x, dy = e.clientY-drag.y;
    if (!drag.moving && Math.hypot(dx,dy) < 5) return;
    if (Math.abs(e.clientX-drag.prev) >= 1) drag.dir = Math.sign(e.clientX-drag.prev);
    drag.prev = e.clientX;
    drag.moving = true;
    canvas.classList.add('pet-dragging');
    walk(drag.dir);
    placed = {left:drag.left+dx, top:drag.top+dy};
    schedule();
  },options);
  for (const name of ['pointerup','pointercancel','lostpointercapture']) canvas.addEventListener(name,finish,options);
  window.addEventListener('blur',finish,options);
  canvas.addEventListener('dblclick', e => {
    e.preventDefault();
    if (!drag && performance.now()-lastDrag > 350) open?.();
  },options);
  canvas.addEventListener('keydown', e => {
    if (drag || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Enter' || e.key === ' ') open?.();
    else if (e.key === 'Home') {
      placed = null;
      root.classList.remove('session-pet-indicator--placed');
      root.style.left = root.style.top = '';
      save();
      schedule();
    } else {
      const move = {ArrowUp:[0,-1],ArrowDown:[0,1],ArrowLeft:[-1,0],ArrowRight:[1,0]}[e.key];
      if (!move) return;
      const rect = root.getBoundingClientRect();
      placed = {left:rect.left+move[0]*12,top:rect.top+move[1]*12};
      layout();
      save();
    }
    e.preventDefault();
  },options);
  const observer = new ResizeObserver(schedule);
  for (const el of [root,bubble,chat,composer]) if (el) observer.observe(el);
  window.addEventListener('resize',schedule,options);
  window.visualViewport?.addEventListener('resize',schedule,options);
  window.visualViewport?.addEventListener('scroll',schedule,options);
  document.addEventListener('ice:composer-layout',schedule,options);
  schedule();
  return {
    schedule,
    dispose() {
      finish();
      events.abort();
      cancelAnimationFrame(layoutFrame);
      observer.disconnect();
    },
  };
}
