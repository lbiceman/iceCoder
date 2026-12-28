/** The chat and the preview use the same original iceCoder pixel character. */
import { getLocale, t } from './i18n.ts';
import { SESSION_PET_EYE_COLOR, buildSessionPetCanvasAriaLabel, SESSION_PET_DISPLAY_NAME } from './session-pet-palette.js';
import { HARNESS_PET_EXPRESSIONS, petLabel, petPose } from './session-pet-harness-expr.js';
import { drawIceBean, SIZE } from './views/ice-bean.js';
import { positionPet } from './views/pet-position.js';

const PET_BUBBLE_MAX_CHARS = 42;
function clampBubbleLine(text) {
  if (text === undefined || text === null) return '';
  const s = String(text).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  let line = s.split(/\r\n|\n|\r/)[0].trim();
  if (line.length > PET_BUBBLE_MAX_CHARS) {
    line = `${line.slice(0, PET_BUBBLE_MAX_CHARS - 1)}…`;
  }
  return line;
}

const LEGACY_PET_STATE = {
  success: 'clap',
  happy: 'clap',
  thinking: 'running',
  working: 'tool_calling',
  confused: 'error',
  alert: 'error',
  anxious: 'recovering',
  rest: 'idle',
  surprised: 'planning',
  sad: 'cancelling',
  crying: 'user_checkpoint',
  angry: 'error',
  curious: 'planning',
  dizzy: 'recovering',
  shy: 'tool_confirm',
  love: 'memory',
  weary: 'error',
  focused: 'running',
  read: 'streaming',
  determined: 'tool_calling',
  playful: 'idle',
  wave: 'idle',
};


export function resolvePetState(value) {
  const next = LEGACY_PET_STATE[value] || value;
  return Object.hasOwn(HARNESS_PET_EXPRESSIONS, next) ? next : 'idle';
}

function formatTokenCount(n) {
  if (n >= 1000000) return (n / 1000000).toFixed(1)+'M';
  if (n >= 1000) return (n / 1000).toFixed(1)+'K';
  return String(n);
}

function create(root, { enableDrag = true, open, preferences } = {}) {
  const canvas = root.querySelector('.pet-canvas');
  const bubble = root.querySelector('.pet-bubble');
  const turn = root.querySelector('.status-turn');
  const live = document.createElement('span');
  live.className = 'session-pet-indicator__token-live';
  live.setAttribute('aria-live','polite');
  root.append(live);

  // Keep the native bitmap at one cell per pixel, including on high-DPI screens.
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d', {alpha:true});
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  let state = 'idle';
  let direction = 0;
  let stateStart = performance.now();
  let walkStart = 0;
  let eyeColor = SESSION_PET_EYE_COLOR;
  let meter = {};
  let decile = -1;
  let inView = true;
  let requested = true;
  let enabled = !preferences;
  let visible;
  let unsubscribe;
  let timer;
  let disposed = false;
  const drag = enableDrag ? positionPet(root,canvas,walk,open) : null;
  const observer = new IntersectionObserver(([entry]) => {
    inView = entry.isIntersecting;
    paint();
  });
  observer.observe(canvas);
  motion.addEventListener('change',paint);
  document.addEventListener('visibilitychange',paint);

  // Harness events may request display, but only the user can re-enable the pet.
  function syncVisibility() {
    const next = enabled && requested;
    if (disposed || visible === next) return;
    visible = next;
    root.hidden = !visible;
    root.classList.toggle('active',visible);
    if (visible) drag?.schedule();
    paint();
  }
  function applyPreferences(prefs) {
    enabled = prefs.showPet !== false;
    syncVisibility();
  }
  syncVisibility();
  preferences?.whenReady().then(() => {
    if (disposed) return;
    unsubscribe = preferences.onChange(applyPreferences);
    applyPreferences(preferences.get());
  });

  function paint() {
    clearTimeout(timer);
    if (disposed || !ctx || !visible || !inView || document.hidden) return;
    const elapsed = performance.now() - (direction ? walkStart : stateStart);
    const pose = petPose(state,elapsed,{walking:!!direction,direction,reduced:motion.matches});
    if (canvas.dataset.action !== pose.action) canvas.dataset.action = pose.action;
    drawIceBean(ctx,pose,{eyeColor, tokenPct:meter.tokenPct});
    if (!motion.matches) timer = setTimeout(paint, direction ? 85 : 120);
  }
  function describe() {
    const label = petLabel(direction ? 'walk' : state, getLocale()==='en');
    root.dataset.state = state;
    canvas.dataset.facing = direction < 0 ? 'left' : direction > 0 ? 'right' : 'front';
    const usage = buildSessionPetCanvasAriaLabel(meter);
    const hint = t('chat.petCanvas',{name:SESSION_PET_DISPLAY_NAME});
    canvas.title = label+' · '+hint+'\n'+usage;
    canvas.setAttribute('aria-label',label+' · '+hint+' '+usage);
  }
  function walk(next) {
    if (direction === next) return;
    if (!direction) walkStart = performance.now();
    direction = next;
    describe();
    paint();
  }
  function setState(value) {
    const next = resolvePetState(value);
    if (next === state) return;
    state = next;
    stateStart = performance.now();
    describe();
    if (!direction) paint();
  }
  function setTokenUsage(used=0, max=0, output=0) {
    const tokenPct = max > 0 ? Math.min(100,Math.max(0,Math.round(used / max * 100))) : 0;
    const changed = meter.tokenPct !== tokenPct;
    meter = { tokenPct,tokenMax:max, tokenUsedLabel:formatTokenCount(used),
      tokenMaxLabel:formatTokenCount(max),outputLabel:formatTokenCount(output) };
    const next = Math.floor(tokenPct/10);
    if (decile >= 0 && decile !== next) live.textContent = t('pet.usage',{pct:tokenPct});
    decile = next;
    describe();
    if (changed) paint();
  }
  setTokenUsage();
  return {
    setState, setTokenUsage,
    setEyeColor(hex) {
      if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) return;
      eyeColor = hex;
      paint();
    },
    setBubbleText(value) {
      const text = clampBubbleLine(value);
      if (!bubble || bubble.textContent === text) return;
      bubble.textContent = text;
      bubble.classList.toggle('has-text',!!text);
      if (visible) drag?.schedule();
    },
    setTurnLabel(value) { if (turn) turn.textContent = value || ''; },
    setVisible(value) {
      requested = !!value;
      syncVisibility();
    },
    isVisible() { return visible; },
    dispose() {
      disposed = true;
      unsubscribe?.();
      clearTimeout(timer);
      observer.disconnect();
      drag?.dispose();
      live.remove();
      document.removeEventListener('visibilitychange',paint);
      motion.removeEventListener('change',paint);
    },
  };
}

window.SessionPet = { create };
window.SESSION_PET_DISPLAY_NAME = SESSION_PET_DISPLAY_NAME;
