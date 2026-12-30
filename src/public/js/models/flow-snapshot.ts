/** Local storage and renderer state must not share mutable arrays or DOM nodes. */
function cloneRoundRecord(record: Record<string, unknown>) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  return {
    iteration: record.iteration,
    startTs: record.startTs,
    endTs: record.endTs,
    status: record.status,
    toolCallIds: Array.isArray(record.toolCallIds) ? record.toolCallIds.slice() : [],
    branchReasons: Array.isArray(record.branchReasons) ? record.branchReasons.slice() : [],
    stopReason: record.stopReason || '',
    completionReason: record.completionReason || '',
    completionStatus: record.completionStatus || '',
    activeTitle: record.activeTitle || '',
    phase: record.phase || '',
  };
}

function cloneToolRecord(record: Record<string, unknown>) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  return {
    toolCallId: record.toolCallId || '',
    toolName: record.toolName || '',
    callTs: record.callTs,
    resultTs: record.resultTs,
    status: record.status || 'running',
    detail: record.detail || '',
    target: record.target || '',
    iteration: record.iteration,
  };
}

export function copyFlowRecords(roundRecords: unknown, toolRecords: unknown) {
  const rounds = Array.isArray(roundRecords) ? roundRecords.map(cloneRoundRecord).filter(r => r != null) : [];
  const tools = Array.isArray(toolRecords) ? toolRecords.map(cloneToolRecord).filter(t => t != null) : [];
  return {rounds, tools};
}

export function indexFlowRecords({rounds, tools}: ReturnType<typeof copyFlowRecords>) {
  const roundRecordByIteration: Record<string, typeof rounds[number]> = Object.create(null);
  const toolRecordById: Record<string, typeof tools[number]> = Object.create(null);
  const toolCallIds: Record<string, true> = Object.create(null);
  for (const row of rounds) {
    if (typeof row.iteration === 'number') roundRecordByIteration[String(row.iteration)] = row;
  }
  for (const row of tools) {
    if (typeof row.toolCallId !== 'string' || !row.toolCallId) continue;
    toolRecordById[row.toolCallId] = row;
    toolCallIds[row.toolCallId] = true;
  }
  return {roundRecordByIteration, toolRecordById, toolCallIds, uniqueToolCallCount:Object.keys(toolCallIds).length};
}

/** A busy stream can keep a trailing debounce pending for the entire task.
 * Bound the unsaved interval and never fire a queued write through a new handler. */
export function createFlowPersistence(warn: (where:string, error:unknown) => void) {
  let handler: (()=>void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startedAt: number | undefined;

  function cancelFlowPersist() {
    if (timer !== undefined) clearTimeout(timer);
    timer = startedAt = undefined;
  }
  function persist(where:string) {
    cancelFlowPersist();
    try { handler?.(); } catch (error) { warn(where, error); }
  }
  function scheduleFlowPersist() {
    if (!handler) return;
    if (timer !== undefined) clearTimeout(timer);
    const now = Date.now();
    startedAt ??= now;
    const delay = Math.max(0, Math.min(250, 2000 - (now - startedAt)));
    timer = setTimeout(() => persist('scheduleFlowPersist'), delay);
  }
  function flushFlowPersist() { persist('flushFlowPersist'); }
  function registerFlowPersist(next: (()=>void) | null) {
    if (next !== handler) cancelFlowPersist();
    handler = typeof next === 'function' ? next : null;
  }
  return { registerFlowPersist, scheduleFlowPersist, flushFlowPersist, cancelFlowPersist };
}
