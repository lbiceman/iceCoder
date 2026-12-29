import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TaskState } from '../../src/harness/task-state.js';

import {
  buildVerificationPlan,
  DEFAULT_VERIFICATION_TIMEOUT_MS,
  parseVerificationCommandsFromGoal,
  resolveVerificationPlan,
} from '../../src/harness/verification-plan.js';

const temporaryRoots: string[] = [];

function temporaryWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'ice-verification-plan-'));
  temporaryRoots.push(root);
  return root;
}

function writeJson(root: string, name: string, value: unknown): void {
  writeFileSync(join(root, name), JSON.stringify(value), 'utf8');
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('parseVerificationCommandsFromGoal', () => {
  it.each([
    ['`src/foo.ts`，验收命令：`npm test`。', ['npm test']],
    ['`README.md`；完成条件：必须运行 `pytest -q`。', ['pytest -q']],
    ['`available = onHand - reserved`，must run `cargo test`.', ['cargo test']],
    ['ordinary example `npm run build`, must pass `npm test`.', ['npm test']],
    ['ordinary `build`; completion condition: must run `go test ./...`.', ['go test ./...']],
  ])('does not reverse-capture ordinary backticks: %s', (goal, expected) => {
    expect(parseVerificationCommandsFromGoal(goal)).toEqual(expected);
  });

  it('extracts only backtick commands governed by an adjacent Chinese marker', () => {
    const goal = [
      '请阅读 `README.md`，不要把普通反引号当命令。',
      '示例可使用 `npm run build`，但它不是完成条件。',
      '验收命令：`npm test`、`npm run lint`、`npm test`。',
    ].join('\n');

    expect(parseVerificationCommandsFromGoal(goal)).toEqual([
      'npm test',
      'npm run lint',
    ]);
  });

  it.each([
    '完成条件：必须运行 `pnpm test`。',
    '完成条件：必须通过 `pnpm test`。',
    '验收命令：`pnpm test`。',
    '验收命令是 `pnpm test`。',
    '验收命令为 `pnpm test`。',
    '验收命令 `pnpm test`。',
    '完成条件：`pnpm test`。',
    '你必须运行 `pnpm test` 才能结束。',
    'Acceptance: `pnpm test`.',
    'Completion condition: `pnpm test`.',
    'Before finish: `pnpm test`.',
    'Must run `pnpm test`.',
    'Must pass `pnpm test`.',
    '`pnpm test` before finish.',
  ])('recognizes the strict marker in %s', (goal) => {
    expect(parseVerificationCommandsFromGoal(goal)).toEqual(['pnpm test']);
  });

  it('rejects ordinary backticks and unsafe command strings', () => {
    const tooLong = 'x'.repeat(501);
    const goal = [
      '可以参考 `npm test`，但没有验收 marker。',
      `验收命令：\`npm test\`、\`has\u0000nul\`、\`${tooLong}\`.`,
      '完成条件：必须运行 ``。',
    ].join('\n');

    expect(parseVerificationCommandsFromGoal(goal)).toEqual(['npm test']);
  });

  it('parses a markdown command list after an explicit marker', () => {
    expect(parseVerificationCommandsFromGoal([
      '验收命令：',
      '- `npm test`',
      '- `turbo run lint`',
    ].join('\n'))).toEqual(['npm test', 'turbo run lint']);
  });

  it('preserves explicit commands without applying the legacy runner whitelist', () => {
    expect(parseVerificationCommandsFromGoal([
      '验收命令：`turbo test`、`nx affected --target=test`、`cross-env NODE_ENV=test vitest`、',
      '`bin/ci.sh`、`C:\\repo\\tools\\verify.exe --all`。',
    ].join(''))).toEqual([
      'turbo test',
      'nx affected --target=test',
      'cross-env NODE_ENV=test vitest',
      'bin/ci.sh',
      'C:\\repo\\tools\\verify.exe --all',
    ]);
  });

  it.each([
    'CI',
    'utf8',
    '全部通过',
    'smoke',
  ])('rejects an adjacent non-runner bare marker value: %s', (candidate) => {
    expect(parseVerificationCommandsFromGoal(`验收命令：\`${candidate}\`。`)).toEqual([]);
  });

  it.each([
    'turbo',
    'nx',
  ])('keeps a real bare command runner: %s', (runner) => {
    expect(parseVerificationCommandsFromGoal(`验收命令：\`${runner}\`。`)).toEqual([runner]);
  });

  it.each([
    'acceptance criteria mention `npm test` here',
    'The acceptance criteria mention `npm test` here.',
    'This completion condition mentions `npm test` here.',
  ])('rejects loose marker prose: %s', (goal) => {
    expect(parseVerificationCommandsFromGoal(goal)).toEqual([]);
  });
});

describe('buildVerificationPlan', () => {
  it('builds a stable plan with safe defaults and ordered deduplication', () => {
    const root = temporaryWorkspace();
    const first = buildVerificationPlan({
      source: 'user',
      workspaceRoot: root,
      commands: [' npm test ', 'npm run lint', 'npm test', '', 'bad\ncommand'],
    });
    const second = buildVerificationPlan({
      source: 'user',
      workspaceRoot: root,
      commands: ['npm test', 'npm run lint'],
    });

    expect(first).not.toBeNull();
    expect(first).toEqual(second);
    expect(first?.commands).toEqual([
      { command: 'npm test', required: true, timeoutMs: DEFAULT_VERIFICATION_TIMEOUT_MS },
      { command: 'npm run lint', required: true, timeoutMs: DEFAULT_VERIFICATION_TIMEOUT_MS },
    ]);
    expect(first?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(first?.id).toBe(`verification:${first?.fingerprint.slice(0, 16)}`);
  });

  it('fingerprints source, command order, flags, timeout, and workspace semantics', () => {
    const root = temporaryWorkspace();
    const baseline = buildVerificationPlan({
      source: 'user',
      workspaceRoot: root,
      commands: [
        { command: 'npm test', required: true, timeoutMs: 1000 },
        { command: 'npm run lint', required: false, timeoutMs: 2000 },
      ],
    })!;
    const variants = [
      buildVerificationPlan({
        source: 'runtime_default',
        workspaceRoot: root,
        commands: baseline.commands,
      }),
      buildVerificationPlan({
        source: 'user',
        workspaceRoot: root,
        commands: [...baseline.commands].reverse(),
      }),
      buildVerificationPlan({
        source: 'user',
        workspaceRoot: root,
        commands: [{ ...baseline.commands[0]!, required: false }, baseline.commands[1]!],
      }),
      buildVerificationPlan({
        source: 'user',
        workspaceRoot: root,
        commands: [{ ...baseline.commands[0]!, timeoutMs: 1001 }, baseline.commands[1]!],
      }),
      buildVerificationPlan({
        source: 'user',
        workspaceRoot: join(root, 'other'),
        commands: baseline.commands,
      }),
    ];

    expect(new Set(variants.map(plan => plan?.fingerprint)).size).toBe(variants.length);
    expect(variants.every(plan => plan?.fingerprint !== baseline.fingerprint)).toBe(true);
  });

  it('returns null when every command is invalid', () => {
    expect(buildVerificationPlan({
      source: 'runtime_default',
      workspaceRoot: temporaryWorkspace(),
      commands: ['', 'bad\r\ncommand', `x${'y'.repeat(500)}`, 'has\u0000nul'],
    })).toBeNull();
  });
});

describe('resolveVerificationPlan', () => {
  it('prefers strict user commands over the runtime default', async () => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', { scripts: { test: 'vitest --run' } });
    writeFileSync(join(root, 'pnpm-lock.yaml'), '', 'utf8');

    await expect(resolveVerificationPlan({
      goal: '完成条件：必须运行 `cargo test`、`cargo clippy`。',
      workspaceRoot: root,
    })).resolves.toMatchObject({
      kind: 'resolved',
      plan: {
        source: 'user',
        commands: [
          { command: 'cargo test', required: true, timeoutMs: DEFAULT_VERIFICATION_TIMEOUT_MS },
          { command: 'cargo clippy', required: true, timeoutMs: DEFAULT_VERIFICATION_TIMEOUT_MS },
        ],
      },
    });
  });

  it('uses the runtime default when the goal has no verification marker', async () => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', { scripts: { test: 'vitest --run' } });
    const warnings: Array<{ kind: string; source: string }> = [];

    await expect(resolveVerificationPlan({
      goal: '普通说明里出现 `npm run build`。',
      workspaceRoot: root,
      onWarning: warning => warnings.push(warning),
    })).resolves.toMatchObject({
      kind: 'resolved',
      plan: {
        source: 'runtime_default',
        commands: [
          { command: 'npm test', required: true, timeoutMs: DEFAULT_VERIFICATION_TIMEOUT_MS },
        ],
      },
    });
    expect(warnings).toEqual([]);
  });

  it.each([
    'bad\u0000command',
    'bad\ncommand',
    'x'.repeat(501),
  ])('warns and does not fall back for unsafe explicit command %#', async (candidate) => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', { scripts: { test: 'vitest --run' } });
    const warnings: Array<{ kind: string; source: string }> = [];

    await expect(resolveVerificationPlan({
      goal: `验收命令：\`${candidate}\`。`,
      workspaceRoot: root,
      onWarning: warning => warnings.push(warning),
    })).resolves.toEqual({
      kind: 'invalid',
      source: 'user',
      reason: 'unsafe_user_command',
    });
    expect(warnings).toEqual([
      expect.objectContaining({
        kind: 'invalid_command',
        source: 'user_goal',
      }),
    ]);
  });

  it('warns and falls back when marked values are simply not commands', async () => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', { scripts: { test: 'vitest --run' } });
    const warnings: Array<{ kind: string; source: string }> = [];

    await expect(resolveVerificationPlan({
      goal: '验收命令：`src/foo.ts`、`docs/runbook.md`、`source of truth`。',
      workspaceRoot: root,
      onWarning: warning => warnings.push(warning),
    })).resolves.toMatchObject({
      kind: 'resolved',
      plan: {
        source: 'runtime_default',
        commands: [{ command: 'npm test' }],
      },
    });
    expect(warnings).toHaveLength(3);
    expect(warnings.every(warning => warning.kind === 'invalid_command')).toBe(true);
  });

  it.each([
    ['pnpm-lock.yaml', 'pnpm test'],
    ['yarn.lock', 'yarn test'],
    ['bun.lock', 'bun test'],
    ['bun.lockb', 'bun test'],
    ['package-lock.json', 'npm test'],
  ])('selects %s for the safe test default', async (lockfile, expectedCommand) => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', {
      scripts: {
        test: 'vitest --run',
        build: 'dangerous-build',
        migrate: 'dangerous-migrate',
        snapshot: 'dangerous-snapshot',
      },
    });
    writeFileSync(join(root, lockfile), '', 'utf8');

    await expect(resolveVerificationPlan({
      goal: '实现功能，没有验收 marker。',
      workspaceRoot: root,
    })).resolves.toMatchObject({
      kind: 'resolved',
      plan: {
        source: 'runtime_default',
        commands: [{ command: expectedCommand, required: true }],
      },
    });
  });

  it.each([
    ['go.mod', 'module example.org/app', 'go test ./...'],
    ['Cargo.toml', '[package]', 'cargo test'],
    ['pom.xml', '<project/>', 'mvn test'],
    ['build.gradle.kts', '', 'gradle test'],
    ['App.sln', '', 'dotnet test'],
    ['Package.swift', '', 'swift test'],
    ['pyproject.toml', '[tool.pytest.ini_options]', (process.platform === 'win32' ? 'python' : 'python3') + ' -m pytest -q'],
  ])('discovers a test command from %s', async (name, contents, command) => {
    const root = temporaryWorkspace();
    writeFileSync(join(root, name), contents);
    expect(await resolveVerificationPlan({ workspaceRoot: root, goal: '修复排序' })).toMatchObject({
      kind: 'resolved', plan: { commands: [{ command, required: true }] },
    });
  });

  it('selects the changed language in a mixed repository and respects explicit commands', async () => {
    const root = temporaryWorkspace();
    writeFileSync(join(root, 'go.mod'), 'module example.org/app');
    writeJson(root, 'package.json', { scripts: { test: 'vitest' } });
    const opts = { workspaceRoot: root, changedFiles: ['service/main.go'], goal: '修复排序' };
    expect(await resolveVerificationPlan(opts)).toMatchObject({ plan: { commands: [{ command: 'go test ./...' }] } });
    expect(await resolveVerificationPlan({ ...opts, goal: '验收命令：`npm test`' })).toMatchObject({
      plan: { source: 'user', commands: [{ command: 'npm test' }] },
    });
  });

  it('scopes mixed monorepo tests to the closest runner and does not count partial coverage', async () => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', { scripts: { test: 'vitest' } });
    for (const name of ['packages/lib', 'packages/app ui', 'api', 'bad&path']) mkdirSync(join(root, name), { recursive: true });
    writeJson(root, 'packages/lib/package.json', { scripts: { test: 'vitest' } });
    writeJson(root, 'packages/app ui/package.json', { scripts: { test: 'node test' } });
    writeFileSync(join(root, 'api/go.mod'), 'module example.org/api');
    writeFileSync(join(root, 'bad&path/go.mod'), 'module example.org/invalid');
    const changedFiles = ['api/server.go', 'packages/lib/index.ts', 'packages/lib/test.ts', join(root, 'packages/app ui/main.js')];
    const plan = await resolveVerificationPlan({ workspaceRoot: root, changedFiles, goal: 'fix bugs' });
    expect(plan).toMatchObject({ plan: { commands: [
      { command: 'cd "api" && go test ./...' }, { command: 'cd "packages/app ui" && npm test' },
      { command: 'cd "packages/lib" && npm test' },
    ] } });
    for (const extra of ['unknown.py', 'bad&path/extra.go', '../outside.ts']) {
      expect(await resolveVerificationPlan({ workspaceRoot: root, changedFiles: [...changedFiles, extra], goal: '' }))
        .toEqual({ kind: 'unavailable' });
    }
  });

  it('covers more than 96 directories and 16 packages without accepting a partial plan', async () => {
    const root = temporaryWorkspace();
    const changedFiles: string[] = [];
    for (let i = 0; i < 20; i++) {
      const dir = 'pkg-' + i;
      mkdirSync(join(root, dir));
      writeJson(root, dir + '/package.json', { scripts: { test: 'vitest' } });
      for (let j = 0; j < 6; j++) changedFiles.push(dir + '/src-' + j + '/mod.ts');
    }
    const resolve = () => resolveVerificationPlan({workspaceRoot: root, changedFiles, goal:''});
    const result = await resolve();
    expect(result.kind === 'resolved' && result.plan.commands).toHaveLength(20);
    changedFiles.reverse();
    expect(await resolve()).toEqual(result);
    changedFiles.push('other/missing.py');
    expect(await resolve()).toEqual({kind:'unavailable'});
  });

  it('uses unittest for standard library test projects without metadata', async () => {
    const root = temporaryWorkspace();
    mkdirSync(join(root, 'tests'));
    writeFileSync(join(root, 'tests/test_add.py'), 'import unittest\nclass Add(unittest.TestCase): pass');
    const plan = await resolveVerificationPlan({ workspaceRoot: root, goal: '', changedFiles: ['tests/test_add.py', 'sum.py'] });
    expect(plan).toMatchObject({ plan: { commands: [
      { command: (process.platform === 'win32' ? 'python' : 'python3') + ' -m unittest discover -s tests' },
    ] } });
  });

  it('falls back to npm without a lockfile', async () => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', { scripts: { test: 'node test.js' } });

    await expect(resolveVerificationPlan({
      goal: '',
      workspaceRoot: root,
    })).resolves.toMatchObject({
      kind: 'resolved',
      plan: {
        source: 'runtime_default',
        commands: [{ command: 'npm test', required: true }],
      },
    });
  });

  it('restores affected packages for shell edits and deleted sources without inventing deliverables', async () => {
    const root = temporaryWorkspace();
    for (const dir of ['ui', 'api']) mkdirSync(join(root, dir));
    writeJson(root, 'ui/package.json', { packageManager: 'pnpm@9.3.0', scripts: { test: 'vitest' } });
    writeFileSync(join(root, 'api/go.mod'), 'module example.org/api');
    const task = new TaskState('update dependencies');
    task.recordCommandWorkspaceMutation(['ui/package.json', 'ui/pnpm-lock.yaml', 'notes.md']);
    task.recordToolResult({ id: 'd', name: 'fs_operation', arguments: { operation: 'delete', path: 'api/old.go' } },
      { success: true, output: '' });
    const restored = new TaskState('');
    restored.applySnapshot(task.snapshot());
    expect(restored.snapshot().filesChanged).toEqual([]);
    const options = { workspaceRoot: root, goal: '', changedFiles: restored.verificationTargets() };
    expect(await resolveVerificationPlan(options)).toMatchObject({ plan: { commands: [
      { command: 'cd "api" && go test ./...' }, { command: 'cd "ui" && pnpm test' },
    ] } });
    options.changedFiles.push('unknown/Cargo.lock');
    expect(await resolveVerificationPlan(options)).toEqual({ kind: 'unavailable' });
  });

  it('ignores unconfigured npm tests and never executes raw package manager metadata', async () => {
    const workspaceRoot = temporaryWorkspace();
    const options = { workspaceRoot, goal: '', changedFiles: ['package.json'] };
    writeJson(workspaceRoot, 'package.json', { scripts: { test: 'echo "Error: no test specified" && exit 1' } });
    expect(await resolveVerificationPlan(options)).toEqual({ kind: 'unavailable' });
    writeJson(workspaceRoot, 'package.json', { packageManager: 'bun@1 && echo unsafe', scripts: { test: 'vitest' } });
    expect(await resolveVerificationPlan(options)).toMatchObject({ plan: { commands: [{ command: 'npm test' }] } });
  });

  it('never selects non-test package scripts as the runtime default', async () => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', {
      scripts: { build: 'vite build', migrate: 'db migrate', snapshot: 'snapshot' },
    });
    await expect(resolveVerificationPlan({
      goal: '',
      workspaceRoot: root,
    })).resolves.toEqual({ kind: 'unavailable' });
  });

  it('does not warn when the lockfile is simply missing', async () => {
    const root = temporaryWorkspace();
    writeJson(root, 'package.json', { scripts: { test: 'vitest --run' } });
    const warnings: Array<{ kind: string; path: string; code?: string }> = [];
    await resolveVerificationPlan({
      goal: '',
      workspaceRoot: root,
      onWarning: warning => warnings.push(warning),
    });
    expect(warnings).toEqual([]);
  });

  it('reports a malformed package manifest while returning no default plan', async () => {
    const root = temporaryWorkspace();
    writeFileSync(join(root, 'package.json'), '{', 'utf8');
    const warnings: Array<{ kind: string; source: string; path: string }> = [];

    await expect(resolveVerificationPlan({
      goal: '',
      workspaceRoot: root,
      onWarning: warning => warnings.push(warning),
    })).resolves.toEqual({ kind: 'unavailable' });
    expect(warnings).toEqual([
      expect.objectContaining({
        kind: 'malformed',
        source: 'package_manifest',
        path: join(root, 'package.json'),
      }),
    ]);
  });
});
