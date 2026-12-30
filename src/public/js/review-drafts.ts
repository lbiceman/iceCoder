export type Draft = { title: string; body: string; revision: string };

// Limit persistence to this browser tab. Fall back to memory for private browsing or quota errors.
const cache = new Map<string, Draft>();
export function reviewDraft(...scope: string[]) {
  const key = 'ice.review.v1.' + JSON.stringify(scope);
  return {
    read(): Draft | undefined {
      if (cache.has(key)) return cache.get(key);
      try {
        const item = JSON.parse(sessionStorage.getItem(key) ?? 'null');
        if (typeof item?.title === 'string' && typeof item.body === 'string' && typeof item.revision === 'string') {
          return { title:item.title.slice(0,200), body:item.body.slice(0,30000), revision:item.revision };
        }
      } catch { /* session storage unavailable */ }
    },
    write(value: Draft) {
      cache.set(key, value);
      try {
        sessionStorage.setItem(key, JSON.stringify(value));
        cache.delete(key);
      } catch { /* keep this document's copy */ }
    },
    clear() {
      cache.delete(key);
      try { sessionStorage.removeItem(key); } catch { /* unavailable */ }
    },
  };
}
