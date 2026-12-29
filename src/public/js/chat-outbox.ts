import { RECEIPT_WINDOW_MS, type ChatPayload, type Delivery, type DeliveryAck, type DeliveryCheck } from '../../contracts/chat-delivery.ts';

interface Entry {
  createdAt: number;
  payload: ChatPayload;
  id: string;
  session: string;
  server?: string;
  firstSent?: number;
  attempts: number;
  uncertain?: boolean;
  receiptOnly?: boolean;
}

type TabStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const key = 'ice:unconfirmed-text:v1';
const maxChars = 128 * 1024;

export function localTabStorage(): TabStorage | undefined {
  try {
    if (!new URLSearchParams(window.location.search).has('token')) return window.sessionStorage;
  } catch { /* Storage may be blocked by the browser. */ }
}

function uuid() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  return [...b].map((v,i) => ([4,6,8,10].includes(i) ? '-' : '') + v.toString(16).padStart(2,'0')).join('');
}

/** Keep attachment bytes in this tab only. Allow a single outstanding request per subscription. */
export class ChatOutbox {
  private items: Entry[] = [];
  private session = '';
  private server = '';
  private flight?: string;
  private checked = new Set<string>();

  constructor(private readonly capacity = 64, private readonly tab?: TabStorage) {
    if (!tab) return;
    try {
      const raw = tab.getItem(key);
      if (!raw) return;
      const rows = raw.length <= maxChars ? JSON.parse(raw) : [];
      const now = Date.now();
      if (Array.isArray(rows)) for (const row of rows.slice(0, capacity)) {
        if (!row || typeof row.session !== 'string' || !/^[\w-]{1,256}$/.test(row.session)
            || !Number.isSafeInteger(row.createdAt)
            || row.createdAt > now || now-row.createdAt >= RECEIPT_WINDOW_MS) continue;
        // Never turn storage into a send queue. The user must first inspect the
        // conversation and explicitly restore the text into the composer.
        const sent = typeof row.id === 'string' && /^[\da-f-]{36}$/i.test(row.id)
          && typeof row.server === 'string' && /^[\w-]{1,128}$/.test(row.server);
        const receiptOnly = sent && row.receiptOnly === true;
        if (!receiptOnly && (typeof row.content !== 'string' || !row.content)) continue;
        this.items.push({id:sent ? row.id : uuid(),session:row.session,createdAt:row.createdAt,
          server:sent ? row.server : undefined, attempts:sent ? 1 : 0,
          uncertain:true,receiptOnly,payload:{type:'message',content:receiptOnly ? '' : row.content}});
      }
    } catch { /* Fall back to memory on corrupt data or denied access. */ }
    this.save();
  }

  private save() {
    if (!this.tab) return;
    // Reserve all sent IDs first. Escaped JSON can be much larger than the
    // original text and must not evict another session's delivery receipt.
    const now = Date.now();
    const items = this.items.filter(e=>now-e.createdAt < RECEIPT_WINDOW_MS);
    const rows = items.map(({session,createdAt,id,server}) => server && server !== 'legacy'
      ? JSON.stringify({session,createdAt,id,server,receiptOnly:true}) : '');
    let remaining = maxChars - 2 - rows.reduce((sum,row)=>sum+row.length+1,0);
    for (const [i,{payload,session,createdAt,id,server,receiptOnly}] of items.entries()) {
      if (receiptOnly || payload.images?.length || payload.referencePaths?.length ||
          payload.skills?.length || payload.command || !payload.content ||
          payload.content.length > remaining + rows[i].length) continue;
      const row = JSON.stringify({session,createdAt,content:payload.content,...(server ? {id,server} : {})});
      if (row.length > remaining + rows[i].length) continue;
      remaining -= row.length - rows[i].length;
      rows[i] = row;
    }
    try {
      if (rows.some(Boolean)) this.tab.setItem(key,'[' + rows.filter(Boolean).join(',') + ']');
      else this.tab.removeItem(key);
    } catch {
      // With little storage left, retain receipt IDs without captions or media.
      const ids = items.filter(e => e.server && e.server !== 'legacy')
        .map(({session,createdAt,id,server}) => ({session,createdAt,id,server,receiptOnly:true}));
      try {
        if (ids.length) this.tab.setItem(key, JSON.stringify(ids));
        else this.tab.removeItem(key);
      } catch {
        try { this.tab.removeItem(key); } catch { /* storage disabled */ }
      }
    }
  }

  count(session: string) { return this.items.filter(e => e.session === session).length; }
  full() { return this.items.length >= this.capacity; }

  enqueue(session: string, payload: ChatPayload) {
    if (!session || this.full()) return false;
    const id = uuid();
    this.items.push({ session, payload: structuredClone({ ...payload, messageId: payload.messageId || id }), id, attempts: 0, createdAt: Date.now() });
    this.save();
    return true;
  }

  subscribe(session: string, server: string) {
    this.session = session;
    this.server = server;
    this.flight = undefined;
    this.checked.clear();
  }

  disconnect() { this.subscribe('', ''); }

  /** Stop may race an ACK. Do not replay this session's unsent work after a reconnect. */
  pause(session: string) {
    for (const item of this.items) {
      if (item.session !== session) continue;
      item.uncertain = true;
      if (this.flight === item.id) this.flight = undefined;
    }
  }

  snapshot(session: string) {
    const first = this.items.find(e => e.session === session);
    const awaiting = !!first && this.flight === first.id;
    return { count: this.count(session), elsewhere: this.items.length - this.count(session),
      uncertain: !!first?.uncertain && !awaiting, awaiting, receiptOnly: !!first?.receiptOnly,
      canRecheck: !!first?.uncertain && !this.flight && !!first.server && first.server !== 'legacy' };
  }

  /** Explicit retries only reopen the receipt probe. Never clear uncertainty
   * or allow the content itself to be re-enqueued by a status request. */
  recheck(session: string) {
    if (session !== this.session || !this.snapshot(session).canRecheck) return false;
    const first = this.items.find(e => e.session === session)!;
    this.checked.delete(first.id);
    return true;
  }

  /** Once per connection, resolve an ambiguous send by ID only. Never replay stored text. */
  nextPacket(canCheck: boolean, now = Date.now()): Delivery | DeliveryCheck | undefined {
    const first = this.items.find(e => e.session === this.session);
    // Reconcile expensive uploads by ID before another transfer, even if the
    // process has not restarted. Unknown delivery keeps the original in memory.
    if (canCheck && !this.flight && first?.server && first.server !== 'legacy' &&
        (first.payload.images?.length || first.payload.content.length >= 16 * 1024)) {
      first.uncertain = true;
    }
    const packet = this.next(now);
    if (packet || !canCheck || this.flight || !this.session || !this.server) return packet;
    if (!first?.uncertain || !first.server || first.server === 'legacy' || this.checked.has(first.id)) return;
    this.checked.add(first.id);
    this.flight = first.id;
    return { type:'delivery_check', deliveryId:first.id, sessionId:first.session, serverId:first.server };
  }

  next(now = Date.now()): Delivery | undefined {
    if (!this.session || !this.server || this.flight) return;
    const first = this.items.find(e => e.session === this.session);
    if (!first || first.uncertain) return;
    if ((first.server && first.server !== this.server) || first.attempts >= 4 ||
        (first.firstSent !== undefined && (now < first.firstSent || now - first.firstSent >= RECEIPT_WINDOW_MS - 30_000))) {
      first.uncertain = true;
      return;
    }
    first.attempts++;
    first.firstSent ??= now;
    if (!first.server) {
      first.server = this.server;
      this.save();
    }
    this.flight = first.id;
    return { ...first.payload, deliveryId: first.id, sessionId: first.session, serverId: this.server };
  }

  retry(id: string) {
    if (id !== this.flight) return false;
    this.flight = undefined;
    return true;
  }

  acknowledge(receipt: DeliveryAck) {
    const i = this.items.findIndex(e => e.id === receipt.deliveryId && e.session === receipt.sessionId);
    if (i < 0) return false;
    const item = this.items[i];
    if (!item.attempts) return false;
    if (item.id === this.flight) this.flight = undefined;
    if (receipt.state === 'accepted') this.items.splice(i, 1);
    else if (receipt.state !== 'session_changed') item.uncertain = true;
    this.save();
    return true;
  }

  takeUncertain(session: string, receiptOnly = false) {
    const index = this.items.findIndex(e => e.session === session && e.uncertain && e.id !== this.flight);
    if (index >= 0 && !!this.items[index].receiptOnly === receiptOnly) {
      const [entry] = this.items.splice(index, 1);
      this.save();
      return entry.payload;
    }
  }
}
