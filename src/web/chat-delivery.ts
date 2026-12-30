import { createHash, randomUUID } from 'node:crypto';
import { RECEIPT_WINDOW_MS, type DeliveryState } from '../contracts/chat-delivery.js';
import { ChatReceiptStore } from './chat-receipt-store.js';

export const deliveryServerId = randomUUID();
interface Receipt {
  session: string;
  cancelled?: boolean;
  fingerprint: string;
  until: number;
  result: Promise<DeliveryState>;
}

/** Never evict an unexpired receipt to admit a new side effect. No message bodies are retained. */
export class DeliveryReceipts {
  private readonly cache = new Map<string, Receipt>();
  private readonly store?: ChatReceiptStore;

  constructor(sessionsDir?: string) {
    if (sessionsDir) this.store = new ChatReceiptStore(sessionsDir, deliveryServerId);
  }

  /** A stop can arrive while the initial on-disk claim is still being flushed. */
  cancelPending(session: string) {
    for (const entry of this.cache.values()) {
      if (entry.session === session && entry.until === Infinity) entry.cancelled = true;
    }
  }

  private async resolve(key:string, entry:Receipt): Promise<DeliveryState> {
    const state = await entry.result;
    // A competing process may have finished flushing after our exclusive open
    // failed. Recheck the original claim only. Never dispatch a second time.
    if (state !== 'uncertain' || !this.store) return state;
    const confirmed = await this.store.lookup(key,deliveryServerId,entry.fingerprint);
    if (confirmed === 'accepted') entry.result = Promise.resolve(confirmed);
    return confirmed;
  }

  async lookup(session: string, id: string, boot: string): Promise<DeliveryState> {
    const key = JSON.stringify([session, id]);
    const live = this.cache.get(key);
    if (boot === deliveryServerId && live && live.until > Date.now()) return this.resolve(key,live);
    return this.store?.lookup(key, boot) ?? 'uncertain';
  }

  accept(session: string, id: string, data: string, process: () => Promise<void>): Promise<DeliveryState> {
    const now = Date.now();
    const key = JSON.stringify([session, id]);
    const fingerprint = createHash('sha256').update(data).digest('hex');
    const known = this.cache.get(key);
    if (known && known.until > now) {
      return known.fingerprint === fingerprint ? this.resolve(key,known) : Promise.resolve('rejected');
    }
    if (this.cache.size >= 8192) {
      for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k);
      if (this.cache.size >= 8192) return Promise.resolve('rejected');
    }
    const dispatch = async () => {
      if (receipt.cancelled) throw new Error('Delivery cancelled before dispatch');
      await process();
    };
    const receipt: Receipt = {
      session, fingerprint, until: Infinity,
      result: Promise.resolve().then(async (): Promise<DeliveryState> => {
        if (this.store) return this.store.route(key, fingerprint, dispatch);
        await dispatch();
        return 'accepted';
      }).catch((): DeliveryState => 'uncertain')
        .finally(() => { receipt.until = Date.now() + RECEIPT_WINDOW_MS; }),
    };
    this.cache.set(key, receipt);
    return receipt.result;
  }
}
