/**
 * Original iceCoder character. All shapes are pixel coordinates on a 48×48 grid.
 * The hat, hair, face and coat are separate so the gaze and stride can turn.
 */
export const SIZE = 48;
const colors = {
  k:'#18223c', n:'#2b3a60', b:'#36568a', d:'#17639a', t:'#1289ae', a:'#19bbcd',
  i:'#60e5ea', l:'#b0fbfa', w:'#f5fffc', g:'#b3d6e6', s:'#729bc0',
  h:'#492d41', r:'#854454', c:'#bb6051', f:'#ffdaac', m:'#f4a278', p:'#fa7870',
  R:'#ac3248', o:'#ee563b', y:'#ff923d', Y:'#ffdc68', v:'#9175e6', V:'#cfafff',
};
function pixels(rows) {
  const runs = [];
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      let end = x + 1;
      while (row[end] === row[x]) end++;
      if (row[x] !== '.') runs.push([row[x], x, y, end - x]);
      x = end;
    }
  });
  return (box, x, y) => { for (const [ink, dx, dy, w] of runs) box(ink, x+dx, y+dy, w); };
}

const cap = pixels([
  '.........kkkkkkkkkk.........',
  '......kkkwwlllliiiakkk......',
  '....kkwwlliiaiiiiiaaaakk....',
  '...kwllliiaaaiiiaaiaaaatk...',
  '..kwlliiiaaaaiiiaaaaiaattk..',
  '..klwiiaiaaaiiaaaaaaiaattk..',
  '.klliiaiaaaaiiaaaaaaatatttk.',
  '.kliaaiaaaaiaaaaaaaaatatttk.',
  '.kiiaaiaaaaiaaaaaaaaatattdk.',
  '.kaaaatttttttttttttttttdddk.',
  '.kkkkkkkkkkkkkkkkkkkkkkkkkk.',
  'kbbdddddddddddddddddddddddbk',
  'kdtattttttttttttttttttttatdk',
  'kdtittttttttttttttttttttatdk',
  'kdttttttttttttttttttttttdddk',
  '.kkkkkkkkkkkkkkkkkkkkkkkkkk.',
]);
const ice = pixels([
  '....kk....',
  '...kwlk...',
  '..kwlik.kk',
  'kkkliakklk',
  'kwiiaakltk',
  '.kitttatk.',
  '..kkddkk..',
]);
const badge = pixels([
  '.kkkkkkkkk.',
  'kgnnnnnnnbk',
  'kwkikkkkknk',
  'kgkkwkkkknk',
  'kskikkllknk',
  '.kbbbbbbbk.',
  '..kkkkkkk..',
]);
const head = pixels([
  '..kkkkkkkkkkkkkkkkkkkk..',
  '.khhrrrchhrrrhrrrhrrrhk.',
  '.khrcrhhrrcrhhrrhhrhrhk.',
  'khrrhhmrrrhmmrrfmhhrhhhk',
  'khrhmffhrhmfffmfffmhhrhk',
  'khhhmffmfffffffffffmhhhk',
  'khhmffffffffffffffffmhhk',
  'khhmffffffffffffffffmhhk',
  '.khmffffffffffffffffmhk.',
  '.khmffffffffffffffffmhk.',
  '..kmffffffffffffffffmk..',
  '...kmmffffffffffffmmk...',
  '....kkmmmmmmmmmmmmkk....',
  '......kkkkkkkkkkkk......',
]);
const ear = pixels([
  '..kkkk..',
  '.kbbbnk.',
  'kbssbbnk',
  'kswgggbk',
  'kswiatbk',
  'kgiatdbk',
  'kbatddnk',
  '.kbbnnk.',
  '..kkkk..',
]);
const jacket = pixels([
  '...kkkkkkkkkkkkk...',
  '..kittttttttttttk..',
  '.kliaatttaaaatttdk.',
  '.kiiatttntaaatttdk.',
  '.kaattwkgktiatttdk.',
  '.katdddkgktattdddk.',
  '.ktdgtdkgktddtddbk.',
  '.ktddddkgkddddddbk.',
  '.kdnnddkgkdddnndbk.',
  '..kkkkkkkkkkkkkkk..',
]);
const scarf = pixels([
  '.kkkkkkkkkkkkkkkkkk.',
  'kyYYYYyyyoooooooyyyk',
  'koyyyyooooooooooRRRk',
  '.kRRRoooooooRRRRRkk.',
  '..kkkkkkkkkkkkkkk...',
]);
const boot = pixels([
  '.knnbnk..',
  '.knnnnk..',
  '.kbbbbkk.',
  'kgwwwgggk',
  'ksggssssk',
  '.kkkkkkk.',
]);
const glove = pixels(['.kkk.','kwwwk','kwggk','.ksk.','..k..']);
const sleeve = pixels(['.kkk.','kitak','katdk','ktdbk','kgnnk','.kkk.']);

// Each leg passes through a planted, extended, lifted and passing pose.
const stride = [0, -4, -6, -4, 0, 4, 6, 4];
const lift = [0, 0, 0, 1, 3, 2, 0, 0];
function feet(box, phase, walking, up) {
  for (const i of [1, 0]) {
    const frame = (phase + i*4) % 8;
    const x = walking ? 19 + i + stride[frame] : 15 + i*9;
    const dy = walking ? lift[frame] : 0;
    box('k', 17+i*7, 36-up, 7, 5);
    box('n', 18+i*7, 37-up, 5, 3);
    boot(box, x, 38 - dy - up);
  }
}

function face(box, x, y, style, ink, look, blink) {
  head(box, x-12, y);
  for (const side of [-1, 1]) {
    const left = x + (side === -1 ? -6 : 3) + look;
    box('p', x + (side === -1 ? -7 : 5), y+9, 2);
    if (style === 'joy') {
      box('k',left+1,y+6,2);
      box('k',left,y+7,1,2); box('k',left+3,y+7,1,2);
    } else if (style === 'sleep' || blink) {
      box('h',left,y+8,4);
      if (style === 'sleep') box('h',left+1,y+9,2);
    } else {
      box('k',left,y+6,3,4);
      box('w',left,y+6);
      box(ink,left+1,y+9,2);
      if (style === 'worry') box('h',left+(side<0?1:-1),y+4,2);
      if (style === 'focus') box('h',left+(side<0?2:-1),y+5,2);
    }
  }
  const mid = x + look;
  if (style === 'joy') {
    box('h',mid-2,y+9,4,2); box('o',mid-1,y+10,2);
  } else if (style === 'worry' || style === 'sleep') box('h',mid-1,y+10,2);
  else { box('h',mid-1,y+10,2); box('h',mid+1,y+9); }
}

/** Draw in local coordinates. All accessories share the same low-res grid as the body. */
export function drawIceBean(ctx, pose, { eyeColor, tokenPct = 0 } = {}) {
  ctx.clearRect(0,0,SIZE,SIZE);
  function box(ink,x,y,w=1,h=1) {
    ctx.fillStyle = colors[ink] || ink;
    ctx.fillRect(x,y,w,h);
  }
  const { phase, walk, flip, up, bob, look, style, blink, hands, accessory } = pose;
  box('rgba(45,75,100,.16)',10,43,28,1);
  box('rgba(45,75,100,.11)',13,44,22,1);
  ctx.save();
  if (flip) { ctx.translate(SIZE,0); ctx.scale(-1,1); }
  const y = bob - up;
  const x = walk ? 26 : 24;
  feet(box, phase, walk, up);
  // Wind-blown scarf tails and backpack behind the coat.
  box('k',13,31+y,6,7); box('b',14,32+y,4,5); box('g',14,32+y,2,2);
  jacket(box,15,29+y);
  const tail = walk ? 4 : 0;
  const end = walk ? (phase%4 < 2 ? 29 : 30) : (phase === 5 ? 32 : 33);
  box('k',7-tail,end+y,6+tail,5);
  box('o',8-tail,end+1+y,5+tail,3);
  box('Y',9-tail,end+1+y,1,3);
  box('k',11,30+y,7,6);
  box('o',11,31+y,6,4);
  box('y',12,31+y,5);
  box('R',11,34+y,5);
  box('o',10,32+y,3,3);
  scarf(box,14,28+y);
  const headY = y + (style === 'sleep' ? 1 : 0);
  face(box, x, 16+headY, style, eyeColor || '#86E0FF', look, blink);
  if (!walk) ear(box,31,19+headY);
  ear(box,walk ? 10 : 9,19+headY);
  cap(box,10,3+headY);
  ice(box,18,Math.max(0,headY));
  badge(box,21+(walk?3:0),12+headY);
  for (let i=0; i<2; i++) {
    const [hx, hy] = hands[i];
    const elbow = i === 0 ? 14 : 29;
    const armX = Math.round((elbow + hx-2)/2);
    const armY = Math.round((31 + hy-2)/2) + y;
    sleeve(box, armX, armY);
    glove(box, hx-2, hy-2+y);
  }
  if (accessory) accessory(box, pose);
  ctx.restore();
  if (tokenPct > 0) {
    const fill = tokenPct < 65 ? 'i' : tokenPct < 85 ? 'Y' : 'p';
    box('k',11,45,26,3);
    box('b',12,46,24);
    box(fill,12,46,Math.max(1, Math.round(24*tokenPct/100)));
  }
}
