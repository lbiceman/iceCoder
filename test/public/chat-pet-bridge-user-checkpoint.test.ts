import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatPetBridge as bridge } from '../../src/public/js/chat-pet-bridge.ts';

const setState = vi.fn(), setBubbleText = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window',{});
  bridge.init({setState, setBubbleText, setTurnLabel:vi.fn(), setVisible:vi.fn(), isVisible:()=>true});
  bridge.resetToIdle();
});
afterEach(() => {
  bridge.resetToIdle();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Harness 与冰豆的通信优先级', () => {
  it('等待接管时忽略普通状态、迟到的工具进度和后台通知，切回会话后仍提示接管', () => {
    bridge.applyHarnessStepToPet({type:'final',stopReason:'user_checkpoint',completionStatus:'paused'},false,false);
    bridge.applyHarnessState('idle');
    bridge.applyHarnessStepToPet({type:'tool_progress',content:'迟到'},false,true);
    bridge.applyMcpReadyToPet({ok:true,toolCount:9},{});
    bridge.applyMemoryNoticesToPet(['已记录'],{});
    bridge.removeThinking(false,false);
    vi.advanceTimersByTime(8000);
    expect(setState).toHaveBeenLastCalledWith('user_checkpoint');
    expect(bridge.isUserCheckpointActive()).toBe(true);
    bridge.captureSnapshot('paused');
    bridge.restoreSnapshot('other',null);
    expect(setState).toHaveBeenLastCalledWith('idle');
    bridge.restoreSnapshot('paused',null);
    expect(setState).toHaveBeenLastCalledWith('user_checkpoint');
    bridge.showThinking(false);
    expect(setState).toHaveBeenLastCalledWith('running');
  });
  it('状态消息优先保留具体节点，确认时不会被流式输出覆盖', () => {
    bridge.applyHarnessState('planning');
    bridge.applyHarnessState('running');
    expect(setState).toHaveBeenLastCalledWith('planning');
    bridge.applyHarnessStepToPet({type:'execution_plan_update',patch:{stepPatches:[{status:'running'}]}},false,true);
    expect(setState).toHaveBeenLastCalledWith('executing');
    bridge.confirmTool(true);
    bridge.applyHarnessStepToPet({type:'stream_delta'},true,true);
    expect(setState).toHaveBeenLastCalledWith('tool_confirm');
    bridge.confirmTool(false);
    bridge.applyHarnessState('restoring');
    expect(setState).toHaveBeenLastCalledWith('restoring');
    bridge.applyHarnessState('idle');
    expect(setState).toHaveBeenLastCalledWith('idle');
  });
  it('新回合和会话恢复会取消旧通知的倒计时', () => {
    bridge.applyMcpReadyToPet({ok:true,toolCount:3},{});
    bridge.showThinking(false);
    vi.advanceTimersByTime(6000);
    expect(setState).toHaveBeenLastCalledWith('running');
    bridge.applyHarnessStepToPet({type:'final',stopReason:'model_done'},false,false);
    bridge.removeThinking(false,false);
    expect(setState).toHaveBeenLastCalledWith('clap');
    bridge.restoreSnapshot('resumed',{isProcessing:true,petState:'tool_calling'});
    vi.advanceTimersByTime(6000);
    expect(setState).toHaveBeenLastCalledWith('tool_calling');
  });
  it('失败动作在 status idle 后短暂保留', () => {
    bridge.applyHarnessStepToPet({type:'final',completionStatus:'failed',content:'没有通过'},false,false);
    bridge.removeThinking(false,false);
    bridge.applyHarnessState('idle');
    expect(setState).toHaveBeenLastCalledWith('error');
    vi.advanceTimersByTime(6000);
    expect(setState).toHaveBeenLastCalledWith('idle');
  });
});
