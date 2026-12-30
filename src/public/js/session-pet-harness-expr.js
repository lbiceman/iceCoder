/** Pose and prop choreography for the chat indicator and the developer preview. */
export const HARNESS_PET_DEMO = [
  { state: 'idle', title: '空闲', en:'Idle', why: '眨眼、张望、招手、喝热饮、打盹' },
  { state: 'planning', title: '规划', en:'Planning', why: '拿铅笔列清单' },
  { state: 'running', title: '处理中', en:'Thinking', why: '用放大镜检查线索' },
  { state: 'executing', title: '执行', en:'Executing', why: '敲键盘，屏幕更新' },
  { state: 'streaming', title: '正在输出', en:'Writing', why: '对话框逐行打字' },
  { state: 'tool_calling', title: '调用工具', en:'Using tools', why: '挥动扳手' },
  { state: 'recovering', title: '重试', en:'Retrying', why: '观察沙漏' },
  { state: 'restoring', title: '恢复上下文', en:'Restoring', why: '从文件夹取出记录' },
  { state: 'cancelling', title: '停止中', en:'Stopping', why: '举起停止牌' },
];
export const HARNESS_PET_DEMO_EXTRAS = [
  { state: 'memory', title: '读取记忆', en:'Memory', why: '翻阅紫色笔记本' },
  { state: 'clap', title: '已完成', en:'Completed', why: '举手跳跃、星光庆祝' },
  { state: 'error', title: '出错', en:'Error', why: '冒汗，亮起叹号' },
  { state: 'tool_confirm', title: '等待确认', en:'Waiting for approval', why: '举手提问' },
  { state: 'user_checkpoint', title: '等待接管', en:'Your turn', why: '挥动格旗' },
];
const labels = new Map([...HARNESS_PET_DEMO, ...HARNESS_PET_DEMO_EXTRAS].map(item => [item.state, item]));
export function petLabel(state, english) {
  if (state === 'walk') return english ? 'Walking' : '走路';
  const info = labels.get(state) || labels.get('idle');
  return english ? info.en : info.title;
}

export const IDLE_POSES = ['rest','glance','wave','sip','doze'];
const idleCycle = [['rest',4400],['glance',2200],['rest',3600],['wave',1800],
  ['rest',5200],['sip',3400],['rest',5200],['doze',5600]];
const period = idleCycle.reduce((sum,[,ms]) => sum+ms,0);
function idlePose(time) {
  let t = time % period;
  for (const [name, duration] of idleCycle) {
    if (t < duration) return name;
    t -= duration;
  }
  return 'rest';
}

function star(p, x, y, light = 'Y') {
  p('d',x-1,y-2,3,5); p('d',x-2,y-1,5,3);
  p(light,x-2,y,5); p(light,x,y-2,1,5); p('w',x,y);
}
function sign(p,x,y,width,height,color) {
  p('k',x+1,y,width-2,height);
  p('k',x,y+1,width,height-2);
  p(color,x+1,y+1,width-2,height-2);
}
function idle(p,{action,phase,bob}) {
  if (action === 'doze') {
    const y = 7 - Math.floor(phase/2);
    p('b',38,y,5); p('b',38,y+4,5);
    for(let i=1;i<=3;i++) p('b',42-i,y+i);
    if (phase > 2) { p('t',43,1,3); p('t',44,2); p('t',43,3,3); }
  }
  if (action === 'sip') {
    const y = 27+bob;
    sign(p,27,y+1,6,6,'i'); sign(p,18,y,11,9,'w');
    p('r',19,y+1,9); p('a',21,y+4,4,2); p('a',22,y+6,2);
    p('s',23,y-2); p('s',24,y-3); p('s',23,y-4-phase%2);
  }
}
function planning(p,{phase,bob}) {
  const y = 29+bob;
  sign(p,15,y,15,12,'w'); p('n',19,y-1,7,3); p('g',20,y,5);
  for(let i=0;i<3;i++) {
    p('b',20,y+3+i*3,7);
    p(phase>=i*2 ? 'a':'g',17,y+3+i*3,2,2);
  }
  const x = 25+phase%3;
  for(let i=0; i<8; i++) {
    p('k',x+i,y+7-i,4,2); p(i>5?'o':'Y',x+1+i,y+7-i,2);
  }
  p('k',x-1,y+9,2);
}
function running(p,{phase,bob}) {
  const x = 32 + [0,1,2,2,1,0,-1,-1][phase], y = 22 + bob + (phase>3?1:0);
  for(let j=7;j>=0;j--) { p('k',x+2+j,y+3+j,4,3); p('y',x+3+j,y+4+j,2); }
  p('k',x-4,y-6,9,13); p('k',x-6,y-4,13,9); p('k',x-5,y-5,11,11);
  p('t',x-3,y-5,7,11); p('t',x-5,y-3,11,7); p('i',x-4,y-4,9,9);
  p('l',x-3,y-3,7,7); p('k',x-3,y-2,4,5); p('w',x-3,y-2,2,2); p('w',x+2,y-3);
}
function executing(p,{phase,bob}) {
  const y = 29+bob;
  sign(p,14,y,20,11,'b'); p('n',15,y+2,18,8);
  p('i',18,y+4,2); p('i',20,y+5,2); p('i',18,y+6,2);
  p('l',23,y+6,phase%6+1); if (phase%2) p('w',24+phase%6,y+4,1,3);
  p('k',12,y+10,24,3); p('g',13,y+11,22); p('s',21,y+11,6);
}
function streaming(p,{phase}) {
  sign(p,31,4,16,12,'w');
  p('k',33,16,4); p('k',33,17,2); p('w',34,15,2);
  p('t',34,7,phase<2 ? 4+phase*5:10);
  if (phase>1) p('b',34,10,phase===2?6:9);
  if (phase>3) p('d',34,13,phase-2);
}
function tool(p,{phase,bob}) {
  const lean = [1,2,3,4,3,2,1,0][phase];
  for(let i=0;i<=10;i++) {
    const x=35+Math.round(i*lean/8);
    p('k',x,33-i+bob,4,3); p('g',x+1,34-i+bob,2);
  }
  const x=32+Math.round(10*lean/8), y=16+bob;
  p('k',x,y+1,10,6); p('k',x+2,y+5,6,4);
  p('s',x+1,y+2,8,4); p('g',x+2,y+4,6,3);
  for(const off of [0,6]) {p('k',x+off,y,4,5); p('w',x+off+1,y+1,2,3);}
  p('i',35,34+bob,3); if (phase===2) star(p,43,11);
}
function recovering(p,{phase,bob}) {
  const y = 27+bob;
  for(let i=0;i<10;i++) {
    const w=Math.abs(i-4);
    p('k',22-w,y+i,4+w*2);
    p('l',23-w,y+i,2+w*2);
    if (i>0 && i<4 && i>=Math.floor(phase/2)) p('y',24-w,y+i,2*w);
    if (i>7-Math.floor(phase/2)) p('y',24-w,y+i,2*w);
  }
  sign(p,16,y-1,16,3,'o'); sign(p,16,y+9,16,3,'o'); p('o',23,y+4+phase%3,2);
}
function restoring(p,{phase,bob}) {
  const y=29+bob;
  sign(p,15,y,18,11,'y'); sign(p,15,y-2,8,5,'Y');
  const top=y+2-[0,1,2,3,4,3,2,1][phase];
  sign(p,18,top,13,9,'w'); p('b',20,top+2,8); p('t',20,top+4,5);
  sign(p,16,y+3,18,8,'Y'); p('y',17,y+8,16);
}
function cancelling(p,{bob}) {
  sign(p,30,20+bob,16,16,'o'); p('w',33,27+bob,10,2);
}
function memory(p,{phase,bob}) {
  const y=29+bob;
  sign(p,14,y,11,10,'v'); sign(p,24,y,11,10,'v');
  for(const x of [16,25]) {
    p('w',x,y-1,8,8); p('g',x,y+7,8); p('s',x+1,y+1,6); p('s',x+1,y+3,5);
  }
  p('V',23,y,2,8); p('V',25+phase%6,y,1,7);
  star(p,39,23-Math.floor(phase/3),'V');
}
function celebrate(p,{phase}) {
  star(p,5,15+phase%3);
  star(p,40,7+phase%3,'i');
  if (phase<4) { p('o',43,20+phase,2,2); p('v',7,8+phase,2,2); }
}
function error(p,{phase}) {
  sign(p,36,5,11,14,'R'); p('w',40,7,3,6); p('w',40,15,3,2);
  p('d',9,16+phase,3,4); p('i',10,15+phase,1,4);
}
function confirm(p,{phase}) {
  const y = 4+(phase<4?0:1);
  sign(p,33,y,13,14,'Y');
  p('k',37,y+3,5); p('k',36,y+4,2,2); p('k',41,y+4,2,3); p('k',39,y+6,3,2);
  p('k',39,y+7,2,2); p('k',39,y+10,2);
}
function checkpoint(p,{phase,bob}) {
  const x = 35, y = 13+bob;
  p('k',x,y-1,2,22); p('w',x,y,1,18);
  for(let i=0;i<3;i++) {
    const top=y+((i+Math.floor(phase/2))%3===0 ? 1:0);
    p('k',x+2+i*3,top-1,3,11);
    for(let j=0;j<3;j++) if ((i+j)%2===0) p('w',x+2+i*3,top+j*3,3,3);
  }
  p('o',x-1,y-3,4,3);
}

export const HARNESS_PET_EXPRESSIONS = {
  idle, planning, running, executing, streaming, tool_calling:tool,
  recovering, restoring, cancelling, memory, clap:celebrate, error, tool_confirm:confirm, user_checkpoint:checkpoint,
};

export function petPose(state, elapsed, {walking = false, direction = 1, reduced = false} = {}) {
  const t = reduced ? 0 : elapsed;
  const phase = Math.floor(t / (walking ? 85 : 150)) % 8;
  const action = walking ? 'walk' : state === 'idle' ? idlePose(t) : state;
  const frame = {
    action, phase, walk:walking, flip:walking && direction < 0, up:0,
    bob: Math.floor(t / 1050)%2, look:0, style:'normal',
    blink: t%3410 >= 3260 || t%5300 >= 5170,
    hands:[[14,36],[34,36]], accessory: walking ? null : HARNESS_PET_EXPRESSIONS[state],
  };
  const pulse = phase<4 ? 0 : 1;
  switch (action) {
    case 'walk': {
      const swing = [0,2,5,3,0,-3,-5,-2][phase];
      frame.bob = phase%4===2 ? -1 : 0;
      frame.hands = [[16+swing,35-Math.abs(swing)], [33-swing,35-Math.abs(swing)]];
      frame.look = 1; break;
    }
    case 'glance': frame.look = pulse ? 1 : -1; break;
    case 'wave': frame.hands[1] = [35+phase%3,27+phase%2]; frame.style='joy'; break;
    case 'sip': frame.hands = [[18,32],[30,32]]; break;
    case 'doze': frame.style = 'sleep'; break;
    case 'running': frame.hands[1] = [38,31]; frame.style='focus'; break;
    case 'planning': frame.hands = [[15,34],[34,31+phase%3]]; break;
    case 'executing': frame.hands = [[14,34+phase%2],[34,35-phase%2]]; frame.style='focus'; break;
    case 'streaming': frame.look=1; frame.hands[1]=[34,31+pulse]; break;
    case 'tool_calling': frame.hands[1]=[35,34]; frame.style='focus'; break;
    case 'recovering': case 'restoring': case 'memory': frame.hands=[[15,34],[33,34]]; break;
    case 'cancelling': case 'user_checkpoint': frame.hands[1]=[35,31]; break;
    case 'clap': frame.style='joy'; frame.up = [0,1,2,2,1,0,0,0][phase]; frame.hands=[[11,28+pulse],[36,28+pulse]]; break;
    case 'error': frame.style='worry'; break;
    case 'tool_confirm': frame.look=1; frame.hands[1]=[31,28+pulse]; break;
  }
  return frame;
}
