import { expect, it, vi } from 'vitest';
import { createPageRegistry } from '../../src/public/js/views/page-registry';
import { ChatSessionStore } from '../../src/public/js/chat-session-store';

it('preserves chat while freeing transient views and updating a mounted mobile conversation', () => {
  const controller = () => ({render:vi.fn(), destroy:vi.fn(), onActivate:vi.fn()});
  const host = {ChatPage:controller(), MemoryPage:controller(), MobileChatPage:controller()};
  const {mount,leave} = createPageRegistry(host as unknown as Window);
  const root = {} as HTMLElement;
  mount('chat',root);
  leave('chat','memory');
  mount('memory',root);
  leave('memory','chat');
  mount('chat',root);
  expect(host.ChatPage.render).toHaveBeenCalledTimes(1);
  expect(host.ChatPage.destroy).not.toHaveBeenCalled();
  expect(host.ChatPage.onActivate).toHaveBeenCalledTimes(1);
  expect(host.MemoryPage.destroy).toHaveBeenCalledTimes(1);
  mount('workChat',root,'first');
  mount('workChat',root,'second');
  expect(host.MobileChatPage.render.mock.calls).toEqual([[root,'first'],[root,'second']]);
});

it('retires superseded session timers and ignores late replies, including a failed old switch', () => {
  vi.useFakeTimers();
  const callbacks: Array<(data:object) => void> = [];
  vi.stubGlobal('window', {ChatWebSocket:{
    on: (_name:string, callback:(data:object)=>void) => callbacks.push(callback),
    off: vi.fn(), isConnected: () => true,
  }});
  try {
    const send = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const first = vi.fn(), second = vi.fn();
    ChatSessionStore.switchSession('first', send, first);
    ChatSessionStore.switchSession('second',send,second);
    callbacks[0]({sessionId:'first',ok:true});
    callbacks[1]({targetId:'first',ok:false,reason:'flush_failed'});
    expect(second).not.toHaveBeenCalled();
    callbacks[1]({sessionId:'second',ok:true});
    vi.advanceTimersByTime(20_000);
    expect(ChatSessionStore.getActiveSessionId()).toBe('second');
    expect(send).toHaveBeenCalledTimes(2);
    expect(first.mock.calls.map(c => c[0])).toEqual([false]);
    expect(second.mock.calls.map(c => c[0])).toEqual([true]);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
