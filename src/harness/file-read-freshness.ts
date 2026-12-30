import { stat } from 'node:fs/promises';
import path from 'node:path';
import { estimateStringTokens } from '../llm/token-estimator.js';
import type { UnifiedMessage } from '../llm/types.js';

/** Local file version for short-lived read evidence. No file contents or absolute
 * paths are copied into metadata. Revalidation never reads the file body. */
export async function readVersion(filePath: string): Promise<string | undefined> {
  try {
    const s = await stat(filePath, { bigint: true });
    return s.isFile() ? [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':') : undefined;
  } catch {
    return undefined;
  }
}

/** Never replay stale source as current code after a shell command or external edit.
 * Bound the amount of I/O. Older unverified reads are cheap to fetch again. */
export async function invalidateChangedReads(messages: UnifiedMessage[], root: string): Promise<void> {
  const checks = new Map<string, Promise<string | undefined>>();
  const jobs: Promise<void>[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const meta = m.toolResultMeta;
    if (m.role !== 'tool' || meta?.toolName !== 'read_file' || !meta.path || !meta.readVersion
      || meta.strategy === 'omitted' || m.apiSealedBy === 'pressureClear') continue;
    const file = path.resolve(root, meta.path);
    const rel = path.relative(root, file);
    if (!checks.has(file) && checks.size < 64 && rel !== '..' && !rel.startsWith('..' + path.sep)
      && !path.isAbsolute(rel)) checks.set(file, readVersion(file));
    jobs.push((async () => {
      if (await checks.get(file) === meta.readVersion) return;
      const hint = '[Historical file version changed or unavailable. Use read_file again before editing.]';
      const { lines, ...rest } = meta;
      messages[i] = { ...m, apiSealedContent: hint, apiSealedBy: 'compaction',
        toolResultMeta: { ...rest, strategy: 'omitted', injectedChars: hint.length,
          injectedTokens: estimateStringTokens(hint), ...(lines ? { omittedLines: [[lines.start, lines.end]] } : {}) } };
    })());
  }
  await Promise.all(jobs);
}
