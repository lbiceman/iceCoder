/** One entry per resource. A session switch invalidates even an in-flight A → B → A read. */
export function sessionResource<T>(activeId: () => string, read: (id: string, signal: AbortSignal) => Promise<T>) {
  let request: { id: string; controller: AbortController; value?: T; pending?: Promise<T> } | undefined;
  function clear() {
    const old = request;
    request = undefined;
    old?.controller.abort();
  }
  function current() {
    if (request && request.id !== activeId()) clear();
    return request;
  }
  function get(onValue?: (value: T) => void, onFailure?: () => void) {
    const existing = current();
    if (existing && !existing.pending) {
      onValue?.(existing.value!);
      return;
    }
    const item = existing ?? { id: activeId(), controller: new AbortController() };
    if (!existing) {
      request = item;
      item.pending = read(item.id, item.controller.signal);
    }
    item.pending!.then(value => {
      if (current() !== item) return;
      item.value = value;
      item.pending = undefined;
      onValue?.(value);
    }, () => {
      if (current() !== item || item.controller.signal.aborted) return;
      onFailure?.();
    });
    // Clear errors only after all callers of the shared request were notified.
    const pending = item.pending!;
    void pending.catch(() => queueMicrotask(() => { if (request === item) clear(); }));
  }
  return { get, clear, peek: () => current()?.value };
}
