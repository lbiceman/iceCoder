import { expect, it, vi } from 'vitest';
import { createSnapshotSync } from '../../src/public/js/models/chat-snapshot-sync.ts';

function fixture() {
  let session = 'one', busy = false;
  const requests: Array<(rows: unknown[], result?: { ok: boolean }) => void> = [];
  const apply = vi.fn(() => true);
  const save = vi.fn();
  const pending: (() => void)[] = [];
  const sync = createSnapshotSync({
    session: () => session, busy: () => busy, mobile: () => false, needsPaint: () => false,
    fetch: done => requests.push(done), separate: msgs => ({msgs}), apply, save,
    paint: done => { if (done) pending.push(done); }, painted() {},
  });
  return { ...sync, requests, apply, pending, save,
    switch() { session = 'two'; }, startTurn() { busy = true; } };
}

it('ignores out-of-order polls, including one superseded by a rollback', () => {
  const sync = fixture();
  sync.syncMessages();
  sync.syncMessages(true);
  const done = vi.fn();
  sync.pullServerChatSnapshotAuthoritative(done);
  sync.syncMessages(true);
  expect(sync.requests).toHaveLength(3);
  sync.requests[2]([]);
  sync.requests[1](['old']);
  sync.requests[0](['stale']);
  expect(done).toHaveBeenCalledWith(true);
  expect(sync.apply).toHaveBeenCalledExactlyOnceWith({msgs: []}, true);
  expect(sync.save).toHaveBeenCalledTimes(1);
});

it('does not throttle another session, save stale renders or overwrite a running turn', () => {
  const sync = fixture();
  sync.syncMessages();
  sync.requests[0](['one']);
  sync.switch();
  sync.syncMessages();
  sync.pending[0]();
  sync.startTurn();
  sync.requests[1](['two']);
  expect(sync.apply).toHaveBeenCalledTimes(1);
  expect(sync.save).not.toHaveBeenCalled();
});

it('retries failed polls without waiting for a throttle interval', () => {
  const sync = fixture();
  sync.syncMessages();
  sync.requests[0]([], {ok:false});
  sync.syncMessages();
  sync.requests[1](['reconnected']);
  sync.pending[0]();
  expect(sync.save).toHaveBeenCalledTimes(1);
});
