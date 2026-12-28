import { describe, expect, it } from 'vitest';
import {
  classifyShellCommand,
  pickBackgroundHardTimeout,
  pickForegroundTimeout,
  SOFT_TIMEOUT_MS,
  HARD_TIMEOUT_NONE,
  FOREGROUND_DEFAULT_TIMEOUT_MS,
  MAX_COMMAND_YIELD_MS,
  MIN_COMMAND_YIELD_MS,
  SHORT_TIMEOUT_MAX_MS,
  BG_SUMMARY_INTERVAL_MS,
  clampCommandYieldMs,
  shellSoftEscalateEnabled,
} from '../../src/tools/shell-runtime-classifier.js';

describe('shell-runtime-classifier — constants', () => {
  it('SOFT_TIMEOUT_MS is 8 seconds (opt-in escalate only)', () => {
    expect(SOFT_TIMEOUT_MS).toBe(8_000);
  });

  it('shellSoftEscalateEnabled defaults off', () => {
    const prev = process.env.ICE_SHELL_SOFT_ESCALATE;
    delete process.env.ICE_SHELL_SOFT_ESCALATE;
    expect(shellSoftEscalateEnabled()).toBe(false);
    process.env.ICE_SHELL_SOFT_ESCALATE = '1';
    expect(shellSoftEscalateEnabled()).toBe(true);
    if (prev === undefined) delete process.env.ICE_SHELL_SOFT_ESCALATE;
    else process.env.ICE_SHELL_SOFT_ESCALATE = prev;
  });

  it('HARD_TIMEOUT_NONE is 0 (unlimited background)', () => {
    expect(HARD_TIMEOUT_NONE).toBe(0);
  });

  it('FOREGROUND_DEFAULT_TIMEOUT_MS is 5 minutes', () => {
    expect(FOREGROUND_DEFAULT_TIMEOUT_MS).toBe(5 * 60 * 1000);
    expect(MAX_COMMAND_YIELD_MS).toBe(5 * 60 * 1000);
    expect(MIN_COMMAND_YIELD_MS).toBe(5_000);
  });

  it('SHORT_TIMEOUT_MAX_MS is 10 seconds', () => {
    expect(SHORT_TIMEOUT_MAX_MS).toBe(10_000);
  });

  it('BG_SUMMARY_INTERVAL_MS is 5 minutes', () => {
    expect(BG_SUMMARY_INTERVAL_MS).toBe(5 * 60 * 1000);
  });
});

describe('classifyShellCommand — long', () => {
  it.each([
    ['tsc --watch'],
    ['tsc -w'],
    ['docker build .'],
    ['docker run nginx'],
    ['docker compose up'],
    ['pip install requests'],
    ['poetry install'],
    ['conda install numpy'],
    ['git clone https://github.com/foo/bar.git'],
    ['curl https://example.com/file.zip -O output.zip'],
    ['curl -o output.zip https://example.com/file.zip'],
  ])('classifies "%s" as long', (cmd) => {
    expect(classifyShellCommand(cmd)).toBe('long');
  });

  it('treats leading whitespace', () => {
    expect(classifyShellCommand('   docker build .   ')).toBe('long');
  });
});

describe('classifyShellCommand — short', () => {
  it.each([
    ['git status'],
    ['git diff'],
    ['git log'],
    ['git log -n 5'],
    ['git branch'],
    ['git show --stat HEAD'],
    ['git rev-parse HEAD'],
    ['git config --get user.email'],
    ['ls'],
    ['ls -la'],
    ['dir'],
    ['pwd'],
    ['cat README.md'],
    ['type package.json'],
    ['head -n 20 file.txt'],
    ['tail -n 10 log.txt'],
    ['wc -l file.txt'],
    ['echo hello'],
    ['which node'],
    ['where npm'],
    ['whoami'],
    ['hostname'],
    ['tsc --noEmit'],
    ['node --version'],
    ['npm --version'],
    ['git --version'],
    ['npm -v'],
    ['node -v'],
  ])('classifies "%s" as short', (cmd) => {
    expect(classifyShellCommand(cmd)).toBe('short');
  });

  it('git diff --stat is NOT short (long-ish diff with stat is still short by spec but excluded)', () => {
    // Per spec: /^git\s+diff(?!\s+--stat)/ — so `git diff --stat` falls through to auto
    expect(classifyShellCommand('git diff --stat')).toBe('auto');
  });
});

describe('classifyShellCommand — auto (fallback)', () => {
  it.each([
    ['some-unknown-command --flag'],
    ['./scripts/custom.sh'],
    ['./scripts/ci.sh'],
    ['node scripts/check.mjs'],
    ['python my-script.py'],
    ['make'],
    ['mvn install'],          // not in either list; falls through
    ['gradlew build'],
    ['npm test'],
    ['npm t'],
    ['npm run test'],
    ['npm run dev'],
    ['npm run start'],
    ['npm run build'],
    ['pnpm test'],
    ['yarn test'],
    ['bun test'],
    ['vitest'],
    ['vitest run'],
    ['jest'],
    ['playwright test'],
    ['cypress run'],
    [''],                      // empty → auto
    ['   '],                   // whitespace only → auto
  ])('classifies "%s" as auto', (cmd) => {
    expect(classifyShellCommand(cmd)).toBe('auto');
  });

  it('npm test and ./scripts/ci.sh share the same auto class', () => {
    expect(classifyShellCommand('npm test')).toBe('auto');
    expect(classifyShellCommand('./scripts/ci.sh')).toBe('auto');
  });
});

describe('classifyShellCommand — edge cases', () => {
  it('npm --version is short, not long (specificity)', () => {
    expect(classifyShellCommand('npm --version')).toBe('short');
    expect(classifyShellCommand('vitest --version')).toBe('auto');
  });

  it('vitest --help is not long', () => {
    expect(classifyShellCommand('vitest --help')).toBe('auto');
  });

  it('git status with extra args is short', () => {
    expect(classifyShellCommand('git status --short')).toBe('short');
  });

  it('does NOT match commands that merely contain a long keyword mid-string', () => {
    expect(classifyShellCommand('echo npm test')).toBe('short'); // matches echo
  });
});

describe('pickBackgroundHardTimeout', () => {
  it('returns unlimited (0) for long', () => {
    expect(pickBackgroundHardTimeout('long')).toBe(HARD_TIMEOUT_NONE);
  });

  it('returns unlimited for explicit background:true on auto', () => {
    expect(pickBackgroundHardTimeout('auto', { explicitBackground: true }))
      .toBe(HARD_TIMEOUT_NONE);
  });

  it('returns unlimited for explicit background:true on short', () => {
    expect(pickBackgroundHardTimeout('short', { explicitBackground: true }))
      .toBe(HARD_TIMEOUT_NONE);
  });

  it('returns unlimited for auto without explicit', () => {
    expect(pickBackgroundHardTimeout('auto')).toBe(HARD_TIMEOUT_NONE);
  });

  it('long with explicit background flag is also unlimited', () => {
    expect(pickBackgroundHardTimeout('long', { explicitBackground: true }))
      .toBe(HARD_TIMEOUT_NONE);
  });
});

describe('pickForegroundTimeout', () => {
  it('caps short to 10s when args.timeout is undefined', () => {
    expect(pickForegroundTimeout('short', undefined)).toBe(SHORT_TIMEOUT_MAX_MS);
  });

  it('caps short to 10s when args.timeout=30000', () => {
    expect(pickForegroundTimeout('short', 30_000)).toBe(SHORT_TIMEOUT_MAX_MS);
  });

  it('does NOT raise short above explicit smaller args.timeout', () => {
    expect(pickForegroundTimeout('short', 5_000)).toBe(5_000);
  });

  it('auto uses args.timeout when provided', () => {
    expect(pickForegroundTimeout('auto', 20_000)).toBe(20_000);
  });

  it('auto uses 5min default when undefined', () => {
    expect(pickForegroundTimeout('auto', undefined)).toBe(FOREGROUND_DEFAULT_TIMEOUT_MS);
  });

  it('auto caps a requested wait at 5 minutes', () => {
    expect(pickForegroundTimeout('auto', 10 * 60 * 1000)).toBe(MAX_COMMAND_YIELD_MS);
    expect(pickForegroundTimeout('auto', 30 * 60 * 1000)).toBe(MAX_COMMAND_YIELD_MS);
  });

  it('auto honors custom default', () => {
    expect(pickForegroundTimeout('auto', undefined, 60_000)).toBe(60_000);
  });

  it('long: foreground timeout falls through to user/default (rare path, shouldBackground would normally trigger)', () => {
    expect(pickForegroundTimeout('long', undefined)).toBe(FOREGROUND_DEFAULT_TIMEOUT_MS);
    expect(pickForegroundTimeout('long', 45_000)).toBe(45_000);
  });

  it('ignores zero / negative args.timeout', () => {
    expect(pickForegroundTimeout('auto', 0)).toBe(FOREGROUND_DEFAULT_TIMEOUT_MS);
    expect(pickForegroundTimeout('auto', -1)).toBe(FOREGROUND_DEFAULT_TIMEOUT_MS);
  });
});

describe('clampCommandYieldMs', () => {
  it('defaults an omitted wait to 5 minutes', () => {
    expect(clampCommandYieldMs(undefined)).toBe(MAX_COMMAND_YIELD_MS);
    expect(clampCommandYieldMs(0)).toBe(MAX_COMMAND_YIELD_MS);
    expect(clampCommandYieldMs(-1)).toBe(MAX_COMMAND_YIELD_MS);
  });

  it('raises sub-5s polls and cuts anything above 5 minutes', () => {
    expect(clampCommandYieldMs(1_000)).toBe(MIN_COMMAND_YIELD_MS);
    expect(clampCommandYieldMs(30_000)).toBe(30_000);
    expect(clampCommandYieldMs(10 * 60 * 1000)).toBe(MAX_COMMAND_YIELD_MS);
  });
});

describe('compound foreground commands', () => {
  it.each(['cd "packages/a" && npm test', 'git status; npm run build', 'pwd\nnode check.js', 'echo ready | npm test'])(
    'does not apply the short timeout of the first command to %s', command => {
      const kind = classifyShellCommand(command);
      expect(kind).toBe('auto');
      expect(pickForegroundTimeout(kind,120000)).toBe(120000);
    });
  it('keeps quoted delimiters and short chains fast', () => {
    expect(classifyShellCommand('echo "test && npm test"')).toBe('short');
    expect(classifyShellCommand('cd "a & b" && git status')).toBe('short');
  });
});
