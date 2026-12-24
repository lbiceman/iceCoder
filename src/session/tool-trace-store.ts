import { promises as fs } from 'node:fs';
import path from 'node:path';
import { enqueueFileWrite } from '../core/file-write-queue.js';
import { writeFileAtomic } from '../memory/file-memory/atomic-write.js';

export const MAX_TOOL_TRACE_DIFF_CHARS = 80_000;

export function toolTraceDiffsPath(sessionsDir: string, sessionId: string): string {
  return path.join(sessionsDir, `${sessionId}.tool-trace-diffs.json`);
}

export function capToolTraceDiffSource(diff: string | null | undefined): string | null {
  if (!diff || typeof diff !== 'string') return null;
  if (diff.length <= MAX_TOOL_TRACE_DIFF_CHARS) return diff;
  return diff.slice(0, MAX_TOOL_TRACE_DIFF_CHARS) + '\n...[diff truncated for session storage]';
}

async function readIndex(file: string): Promise<Record<string,string>> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid tool trace index');
  return Object.fromEntries(Object.entries(data).filter(([,v]) => typeof v === 'string' && v));
}

export async function readToolTraceDiffIndex(sessionsDir: string, sessionId: string) {
  // Display is best effort. Mutations use readIndex directly to avoid silently replacing corrupt history.
  return readIndex(toolTraceDiffsPath(sessionsDir, sessionId)).catch(():Record<string,string> => ({}));
}

export async function removeToolTraceDiffEntries(sessionsDir: string, sessionId: string, ids: string[]) {
  const remove = new Set(ids.filter(id => typeof id === 'string' && id.trim()));
  if (!remove.size) return;
  const file = toolTraceDiffsPath(sessionsDir, sessionId);
  await enqueueFileWrite(file, async () => {
    const index = await readIndex(file);
    const keep = Object.entries(index).filter(([id]) => !remove.has(id));
    if (keep.length === Object.keys(index).length) return;
    if (!keep.length) await fs.rm(file,{force:true});
    else await writeFileAtomic(file, JSON.stringify(Object.fromEntries(keep)));
  });
}

export async function persistToolTraceDiff(sessionsDir: string, sessionId: string,
  toolCallId: string, source: string | null | undefined) {
  const capped = capToolTraceDiffSource(source);
  if (!toolCallId || !capped) return;
  const file = toolTraceDiffsPath(sessionsDir, sessionId);
  await enqueueFileWrite(file, async () => {
    await fs.mkdir(sessionsDir, {recursive:true});
    const index = await readIndex(file);
    await writeFileAtomic(file, JSON.stringify({...index, [toolCallId]:capped}));
  });
}
