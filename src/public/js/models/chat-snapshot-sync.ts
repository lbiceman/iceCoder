type Snapshot = { msgs: unknown[] };
type Done = (accepted: boolean) => void;
interface SnapshotHost {
  session(): string;
  busy(): boolean;
  needsPaint(): boolean;
  mobile(): boolean;
  fetch(callback: (messages: unknown[], result?: { ok: boolean }) => void): void;
  separate(messages: unknown[]): Snapshot;
  apply(snapshot: Snapshot, authoritative: boolean): boolean;
  paint(done?: () => void): void;
  save(): void;
  painted(): void;
}

/** Don't replace a live turn with a stale poll. An explicit pull takes precedence until it settles. */
export function createSnapshotSync(host: SnapshotHost) {
  let lastSession = '';
  let lastRequest = -Infinity;
  let generation = 0;
  let pulling = false;

  function request(authoritative: boolean, force: boolean, done?: Done) {
    const session = host.session();
    if (host.busy()) return done?.(false);
    if (session !== lastSession) {
      lastSession = session;
      lastRequest = -Infinity;
      pulling = false;
    }
    const now = performance.now();
    if (!authoritative && (pulling || (!force && !host.needsPaint() &&
        now - lastRequest < (host.mobile() ? 12000 : 30000)))) return;
    const ticket = ++generation;
    const current = () => ticket === generation && host.session() === session;
    lastRequest = now;
    pulling = authoritative;
    host.fetch((messages, result) => {
      if (!current()) return done?.(false);
      pulling = false;
      if (result?.ok === false || host.busy()) {
        lastRequest = -Infinity;
        return done?.(false);
      }
      const raw = Array.isArray(messages) ? messages : [];
      if (!authoritative && !raw.length) return;
      const updated = host.apply(host.separate(raw), authoritative);
      if (authoritative) {
        if (updated) { host.paint(); host.save(); }
        done?.(true);
      } else if (updated || host.needsPaint()) {
        host.paint(() => {
          if (!current() || host.busy()) return;
          host.save();
          host.painted();
        });
      }
    });
  }

  return {
    syncMessages(force = false) { request(false, force); },
    pullServerChatSnapshotAuthoritative(done?: Done) { request(true, true, done); },
  };
}
