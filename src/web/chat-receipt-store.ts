import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { RECEIPT_WINDOW_MS, type DeliveryState } from '../contracts/chat-delivery.js';
import { processExited, withStoreClaim } from '../core/process-claims.js';

// Bind the complete commit to the delivery key. Detect torn writes and
// accidentally swapped files without retaining session IDs or message bodies.
function checksum(key:string, header:string, commit:string) {
  return createHash('sha256').update(JSON.stringify([key,header,commit])).digest('hex');
}
export class ChatReceiptStore {
  private readonly dir: string;
  private sweepAt = 0;

  constructor(sessionsDir: string, private readonly boot: string) {
    this.dir = path.join(sessionsDir, '.delivery-receipts');
  }

  private file(key: string) {
    return path.join(this.dir, createHash('sha256').update(key).digest('hex') + '.ack');
  }

  async lookup(key: string, boot: string, fingerprint?: string): Promise<DeliveryState> {
    try {
      const raw = await fs.readFile(this.file(key), 'utf8');
      const [header, commit, ...extra] = raw.split('\n');
      const record = JSON.parse(header);
      if (!record.boot || !record.fingerprint || typeof record.fingerprint !== 'string') return 'uncertain';
      if (record.boot !== boot || (fingerprint && fingerprint !== record.fingerprint)) return 'rejected';
      // Receipts from the previous format remain valid for their original window.
      if (record.version === 2) {
        if (extra.length !== 1 || extra[0] !== checksum(key,header,commit)) return 'uncertain';
      } else if (record.version != null || extra.length) return 'uncertain';
      const until = Number(commit);
      if (String(until) !== commit || !Number.isSafeInteger(until) || until <= Date.now()
        || until > Date.now() + RECEIPT_WINDOW_MS) return 'uncertain';
      return 'accepted';
    } catch {
      return 'uncertain';
    }
  }

  async route(key: string, fingerprint: string, dispatch: () => Promise<void>): Promise<DeliveryState> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (Date.now() >= this.sweepAt) {
      this.sweepAt = Date.now() + 5 * 60_000;
      // A second sweeper must not unlink a new claim replacing an expired one.
      void withStoreClaim(path.join(this.dir,'.sweep'), () => this.sweep(), {timeoutMs:0}).catch(() => {});
    }
    let file;
    try {
      file = await fs.open(this.file(key), 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return this.lookup(key, this.boot, fingerprint);
      throw err;
    }
    try {
      const header = JSON.stringify({version:2, boot:this.boot, fingerprint, pid:process.pid});
      await file.writeFile(header + '\n');
      await file.sync();
      try {
        await dispatch();
      } catch (err) {
        // Mark a closed claim so it can expire even if this process stays up.
        await file.writeFile('failed').catch(() => {});
        throw err;
      }
      const commit = String(Date.now() + RECEIPT_WINDOW_MS);
      await file.writeFile(commit + '\n' + checksum(key,header,commit));
      await file.sync();
      return 'accepted';
    } finally {
      await file.close();
    }
  }

  private async sweep() {
    const cutoff = Date.now() - RECEIPT_WINDOW_MS - 60_000;
    for (const entry of await fs.readdir(this.dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9]{64}\.ack$/.test(entry.name)) continue;
      const filename = path.join(this.dir, entry.name);
      const stat = await fs.stat(filename).catch(() => null);
      if (!stat || stat.mtimeMs >= cutoff) continue;
      const raw = await fs.readFile(filename, 'utf8').catch(() => null);
      if (raw === null) continue;
      const [header, commit] = raw.split('\n');
      // A delayed route may outlive the normal replay window. Never remove its
      // claim until it finishes or its owner has demonstrably exited.
      if (!commit) {
        try {
          const { pid } = JSON.parse(header);
          if (Number.isSafeInteger(pid) && pid > 0 && !processExited(pid)) continue;
        } catch { /* Expired incomplete header: dispatch never started. */ }
      } else if (Number(commit) > Date.now()) continue;
      await fs.unlink(filename).catch(() => {});
    }
  }
}
