/** Preserve a bounded sample of original diagnostic lines, even on exit code zero.
 * Count the sample against the caller's allowance. Never infer command success here. */
export function commandDiagnostics(text: string, start: number, end: number, allowance: number) {
  if (allowance < 64 || end <= start) return '';
  const diagnostic = /\b(?:error|fault|fatal|panic|exception|failed|failure|fail|not ok|assertionerror|expected|actual|traceback)\b|错误|失败|异常/i;
  const lines = new Set<string>();
  let size = 0;
  let at = start > 0 ? text.indexOf('\n', start - 1) + 1 : 0;
  if (start > 0 && !at) return '';
  while (at < end && lines.size < 12 && size < allowance) {
    const next = text.indexOf('\n', at);
    if (next < 0 || next > end) break;
    const line = text.slice(at, Math.min(next, at + 480)).trimEnd();
    at = next + 1;
    if (!diagnostic.test(line) || lines.has(line)) continue;
    if (line.length + size + 1 > allowance) break;
    lines.add(line);
    size += line.length + 1;
  }
  return [...lines].join('\n');
}
