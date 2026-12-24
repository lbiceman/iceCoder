import { describe, expect, it } from 'vitest';
import type { HarnessState } from '../../src/types/harness-runtime-state.js';
import { drawIceBean, SIZE } from '../../src/public/js/views/ice-bean.js';
import {
  HARNESS_PET_DEMO, HARNESS_PET_DEMO_EXTRAS, HARNESS_PET_EXPRESSIONS,
  IDLE_POSES, petPose,
} from '../../src/public/js/session-pet-harness-expr.js';

const runtimes: Record<HarnessState, true> = {
  idle:true, running:true, planning:true, executing:true, streaming:true,
  tool_calling:true, recovering:true, restoring:true, cancelling:true,
};
const states = [...HARNESS_PET_DEMO,...HARNESS_PET_DEMO_EXTRAS].map(x=>x.state);

function picture(pose: ReturnType<typeof petPose>) {
  const grid = Array<string>(SIZE*SIZE).fill('');
  let mirror = false;
  const ctx = {
    fillStyle:'',
    save() {}, restore() {mirror=false;}, clearRect() {}, translate() {}, scale() {mirror=true;},
    fillRect(x:number,y:number,w:number,h:number) {
      if (![x,y,w,h].every(Number.isInteger) || x<0 || y<0 || x+w>SIZE || y+h>SIZE || w<=0 || h<=0) {
        throw Error(pose.action+' has a clipped or non-pixel rectangle '+[x,y,w,h].join(','));
      }
      for (let j=y; j<y+h; j++) for (let i=x; i<x+w; i++) {
        grid[j*SIZE+(mirror ? SIZE-1-i : i)] = ctx.fillStyle;
      }
    },
  };
  drawIceBean(ctx,pose,{tokenPct:42});
  return grid;
}

describe('冰豆原生像素动作', () => {
  it('覆盖运行态和互动事件，每种动作都有自己的轮廓', () => {
    expect(HARNESS_PET_DEMO.map(s=>s.state).sort()).toEqual(Object.keys(runtimes).sort());
    expect(states.sort()).toEqual(Object.keys(HARNESS_PET_EXPRESSIONS).sort());
    expect(new Set(states.map(s=>picture(petPose(s,300)).join('|'))).size).toBe(states.length);
  });
  it('所有姿势都在像素网格内，眨眼不丢失道具', () => {
    for (const state of states) {
      const pose = petPose(state,300);
      for(let i=0;i<16;i++) picture(petPose(state,150*i));
      expect(picture({...pose,blink:true}).slice(31*SIZE)).toEqual(picture(pose).slice(31*SIZE));
    }
  });
  it('走路有左右镜像及交替步态，任务状态不会影响迈步', () => {
    const legs = new Set<string>();
    for (let i=0;i<8;i++) {
      const pose = petPose('planning',i*85,{walking:true,direction:1});
      const left = picture(petPose('error',i*85,{walking:true,direction:-1}));
      const right = picture(pose);
      expect(pose.action).toBe('walk');
      legs.add(right.slice(39*SIZE,44*SIZE).join('|'));
      for (let row=0;row<45;row++) {
        expect(left.slice(row*SIZE,(row+1)*SIZE)).toEqual(right.slice(row*SIZE,(row+1)*SIZE).reverse());
      }
    }
    expect(legs.size).toBeGreaterThanOrEqual(5);
  });
  it('空闲有五组动作，减少动态效果时保留静态任务标识', () => {
    const seen = new Set<string>();
    for(let t=0;t<32000;t+=400) {
      const pose = petPose('idle',t);
      seen.add(pose.action);
      picture(pose);
    }
    expect([...seen]).toEqual(IDLE_POSES);
    for(const state of states) expect(petPose(state,11800,{reduced:true})).toEqual(petPose(state,0));
  });
});
