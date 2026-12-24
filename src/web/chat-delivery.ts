import { createHash, randomUUID } from 'node:crypto';
import { RECEIPT_WINDOW_MS, type DeliveryState } from '../contracts/chat-delivery.js';

export const deliveryServerId = randomUUID();
interface Receipt {
  fingerprint: string;
  until: number;
  result: Promise<DeliveryState>;
}

/** Never evict an unexpired receipt to admit a new side effect. No message bodies are retained. */
export class DeliveryReceipts {
  private readonly cache = new Map<string, Receipt>();

  accept(session: string, id: string, data: string, process: () => Promise<void>): Promise<DeliveryState> {
    const now = Date.now();
    const key = JSON.stringify([session, id]);
    const fingerprint = createHash('sha256').update(data).digest('hex');
    const known = this.cache.get(key);
    if (known && known.until > now) {
      return known.fingerprint === fingerprint ? known.result : Promise.resolve('rejected');
    }
    if (this.cache.size >= 8192) {
      for (const [k, v] of this.cache) if (v.until <= now) this.cache.delete(k);
      if (this.cache.size >= 8192) return Promise.resolve('rejected');
    }
    const receipt: Receipt = {
      fingerprint, until: Infinity,
      result: Promise.resolve().then(process).then(
        (): DeliveryState => 'accepted',
        (): DeliveryState => 'uncertain',
      ).finally(() => { receipt.until = Date.now() + RECEIPT_WINDOW_MS; }),
    };
    this.cache.set(key, receipt);
    return receipt.result;
  }
}
