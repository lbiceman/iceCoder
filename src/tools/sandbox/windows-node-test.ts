import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { checkFileBoundary } from './policy.js';

// Node's process-per-file test runner can hang creating child stdio pipes
// under AppContainer. Keep Node inside the same container, with its own
// single-process test mode. Never guess the runner based on a package name.
export function singleProcessTestCommand(root: string, cwd: string, command: string): string | undefined {
  const match = /^(?:cd\s+(?:\/d\s+)?(?:"([^"%!\r\n]+)"|([\w.\-/\\]+))\s*&&\s*)?(node(?:\.exe)?\s+--test|npm(?:\.cmd)?\s+(?:run\s+)?test)$/i.exec(command.trim());
  if (!match) return;
  const flag = '--experimental-test-isolation=none';
  if (/^node/i.test(match[3])) return command.trimEnd() + ' ' + flag;
  const manifest = path.resolve(cwd, match[1] || match[2] || '.', 'package.json');
  try {
    checkFileBoundary(root, manifest);
    const stat = statSync(manifest);
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    const script = JSON.parse(readFileSync(manifest,'utf8'))?.scripts?.test;
    if (typeof script === 'string' && /^node(?:\.exe)?\s+--test$/i.test(script.trim())) {
      return command.trimEnd() + ' -- ' + flag;
    }
  } catch { /* Missing or inaccessible manifest: run the original command. */ }
  return;
}
