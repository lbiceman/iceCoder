import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { looksLikeRunnableCommand } from './run-command-result.js';
import { verificationExtension } from './document-deliverable.js';

/** `project` 仅兼容旧 checkpoint；新解析不会再产出。 */
export type VerificationPlanSource = 'user' | 'project' | 'runtime_default';

export interface VerificationPlanCommand {
  command: string;
  required: boolean;
  timeoutMs: number;
}

export interface VerificationPlan {
  id: string;
  source: VerificationPlanSource;
  commands: VerificationPlanCommand[];
  fingerprint: string;
  workspaceRoot?: string;
}

export type VerificationPlanInvalidReason = 'unsafe_user_command';

export type VerificationPlanResolution =
  | { kind: 'resolved'; plan: VerificationPlan }
  | { kind: 'unavailable' }
  | {
      kind: 'invalid';
      source: 'user';
      reason: VerificationPlanInvalidReason;
    };

export const DEFAULT_VERIFICATION_TIMEOUT_MS = 120_000;
export const MAX_VERIFICATION_COMMAND_LENGTH = 500;
// Keep discovery bounded and below the persisted 256-command evidence window.
const MAX_DISCOVERY_DIRS = 1024;
const MAX_DISCOVERED_CHECKS = 128;

type VerificationCommandInput = string | VerificationPlanCommand;

export interface BuildVerificationPlanOptions {
  source: VerificationPlanSource;
  commands: readonly VerificationCommandInput[];
  workspaceRoot: string;
}

export interface ResolveVerificationPlanOptions {
  goal: string;
  workspaceRoot: string;
  changedFiles?: readonly string[];
  onWarning?: (warning: VerificationPlanWarning) => void;
}

export interface VerificationPlanWarning {
  kind: 'malformed' | 'read_error' | 'invalid_command';
  source: 'user_goal' | 'package_manifest' | 'lockfile';
  path: string;
  code?: string;
  message: string;
}

interface LocatedCommand {
  index: number;
  command: string;
}

const STRICT_MARKER =
  /验收命令(?:\s*(?:[:：]|是|为))?|完成条件(?:\s*(?:[:：]|是|为))?(?:\s*必须(?:运行|通过))?|(?:你\s*)?必须(?:运行|通过)|\bacceptance\s*:|\bcompletion\s+condition\s*:\s*(?:must\s+(?:run|pass)\s*)?|\bmust\s+(?:run|pass)|\bbefore\s+(?:you\s+)?finish(?:\s*[:：])?/gi;
const CODE_SPAN = /`([^`]*)`/g;
const POSTFIX_BEFORE_FINISH = /`([^`]*)`\s+before\s+(?:you\s+)?finish/gi;

interface ParsedVerificationCommands {
  commands: string[];
  unsafeCandidateCount: number;
}

/**
 * 只提取受明确 marker 直接支配的反引号命令。
 * marker 后可跟一个由常见分隔符连接的命令列表；普通反引号不会被全局扫描进计划。
 */
export function parseVerificationCommandsFromGoal(
  goal: string,
  onWarning?: (warning: VerificationPlanWarning) => void,
): string[] {
  return parseVerificationCommands(goal, onWarning).commands;
}

function parseVerificationCommands(
  goal: string,
  onWarning?: (warning: VerificationPlanWarning) => void,
): ParsedVerificationCommands {
  const codeSpans = Array.from(goal.matchAll(CODE_SPAN), match => ({
    index: match.index,
    end: match.index + match[0].length,
    command: match[1] ?? '',
  }));
  const located: LocatedCommand[] = [];

  for (const marker of goal.matchAll(STRICT_MARKER)) {
    const markerEnd = marker.index + marker[0].length;
    const following = codeSpans.filter(span => span.index >= markerEnd);
    let cursor = markerEnd;
    let acceptedAny = false;

    for (const span of following) {
      const separator = goal.slice(cursor, span.index);
      if (hasScopeBoundary(separator)) break;
      if (
        acceptedAny
          ? !isCommandListSeparator(separator)
          : !isMarkerCommandSeparator(separator)
      ) {
        break;
      }
      located.push({ index: span.index, command: span.command });
      acceptedAny = true;
      cursor = span.end;
    }
  }

  for (const match of goal.matchAll(POSTFIX_BEFORE_FINISH)) {
    located.push({ index: match.index, command: match[1] ?? '' });
  }

  located.sort((left, right) => left.index - right.index);
  const commands: string[] = [];
  const seen = new Set<string>();
  let unsafeCandidateCount = 0;
  for (const item of located) {
    const command = normalizeVerificationCommand(item.command);
    if (!command) {
      unsafeCandidateCount += 1;
      emitWarning(onWarning, {
        kind: 'invalid_command',
        source: 'user_goal',
        path: '<goal>',
        message: 'explicit verification command is empty, too long, or contains newline/NUL',
      });
      continue;
    }
    if (!looksLikeRunnableCommand(command)) {
      emitWarning(onWarning, {
        kind: 'invalid_command',
        source: 'user_goal',
        path: '<goal>',
        message: 'explicit marker value is not plausibly executable',
      });
      continue;
    }
    if (seen.has(command)) continue;
    seen.add(command);
    commands.push(command);
  }
  return {
    commands,
    unsafeCandidateCount,
  };
}

export function buildVerificationPlan(
  options: BuildVerificationPlanOptions,
): VerificationPlan | null {
  const commands = normalizePlanCommands(options.commands);
  if (commands.length === 0) return null;

  const fingerprint = createHash('sha256')
    .update(JSON.stringify({
      version: 2,
      source: options.source,
      cwd: normalizeWorkspaceRoot(options.workspaceRoot),
      commands: commands.map(command => ({
        command: normalizeCommandForFingerprint(command.command),
        required: command.required,
        timeoutMs: command.timeoutMs,
      })),
    }))
    .digest('hex');

  return {
    id: `verification:${fingerprint.slice(0, 16)}`,
    source: options.source,
    commands,
    fingerprint,
    workspaceRoot: path.resolve(options.workspaceRoot || '.'),
  };
}

// Only a direct, unconditional instruction opts out of automatic checks.
// Examples, conditional clauses and a request to let the runtime do the checks do not.
export function skipsAutomaticVerification(message: string): boolean {
  const text = message.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
  return /(?:^|[。！？.!?；;\n])\s*(?:please\s+)?(?:do not|don't|don’t|never)\s+(?:run|execute)\s+(?:any\s+)?(?:shell commands(?: or tests)?|tests?|checks?)(?=\s*(?:$|[.!?;\n]))/i.test(text)
    || /(?:^|[。！？；，,\n])\s*(?:请)?(?:不要|不用|无需|禁止|别)(?:再)?(?:运行|执行|跑)?(?:任何)?(?:测试|验收命令|命令行|[Ss]hell\s*命令|命令)(?=\s*(?:$|[。！？；，,\n]))/.test(text);
}

export async function resolveVerificationPlan(
  options: ResolveVerificationPlanOptions,
): Promise<VerificationPlanResolution> {
  const parsedUserCommands = parseVerificationCommands(options.goal, options.onWarning);
  const userPlan = buildVerificationPlan({
    source: 'user',
    commands: parsedUserCommands.commands,
    workspaceRoot: options.workspaceRoot,
  });
  if (parsedUserCommands.unsafeCandidateCount > 0) {
    return { kind: 'invalid', source: 'user', reason: 'unsafe_user_command' };
  }
  if (userPlan) return { kind: 'resolved', plan: userPlan };

  const commands = await discoverVerificationCommands(options);
  const runtimePlan = buildVerificationPlan({
    source: 'runtime_default',
    commands,
    workspaceRoot: options.workspaceRoot,
  });
  return runtimePlan
    ? { kind: 'resolved', plan: runtimePlan }
    : { kind: 'unavailable' };
}

function normalizePlanCommands(
  inputs: readonly VerificationCommandInput[],
): VerificationPlanCommand[] {
  const commands: VerificationPlanCommand[] = [];
  const seen = new Set<string>();

  for (const input of inputs) {
    const rawCommand = typeof input === 'string' ? input : input.command;
    const command = normalizeVerificationCommand(rawCommand);
    if (!command || seen.has(command)) continue;
    seen.add(command);
    commands.push({
      command,
      required: typeof input === 'string' ? true : input.required,
      timeoutMs: typeof input === 'string'
        ? DEFAULT_VERIFICATION_TIMEOUT_MS
        : normalizeTimeout(input.timeoutMs),
    });
  }
  return commands;
}

function normalizeVerificationCommand(command: unknown): string | null {
  if (typeof command !== 'string') return null;
  const normalized = command.trim();
  if (
    !normalized
    || normalized.length > MAX_VERIFICATION_COMMAND_LENGTH
    || /[\r\n\u0000]/.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

function normalizeCommandForFingerprint(command: string): string {
  return command.trim();
}

function normalizeWorkspaceRoot(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot || '.').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeTimeout(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_VERIFICATION_TIMEOUT_MS;
  }
  return Math.floor(timeoutMs);
}

function hasScopeBoundary(separator: string): boolean {
  return /[。.!?！？]/.test(separator) || /\r?\n\s*\r?\n/.test(separator);
}

function isMarkerCommandSeparator(separator: string): boolean {
  return /^[\s:：\-—*+>]*$/i.test(separator);
}

function isCommandListSeparator(separator: string): boolean {
  return /^[\s,，、;；/|→\-—*+>]*(?:(?:and|then|以及|和)\s*)?$/i.test(separator);
}

/** Discover known test entry points only. No arbitrary scripts from manifest fields. */
export async function discoverVerificationCommands(
  options: Pick<ResolveVerificationPlanOptions, 'workspaceRoot' | 'changedFiles' | 'onWarning'>,
): Promise<string[]> {
  if (!options.workspaceRoot.trim()) return [];
  if (!options.changedFiles?.length) {
    return (await inspectTestDirectory(options.workspaceRoot, options.onWarning)).map(e => e.command);
  }
  const root = path.resolve(options.workspaceRoot);
  const canonical = await fs.realpath(root).catch(() => '');
  if (!canonical) return [];
  const byDir = new Map<string, Awaited<ReturnType<typeof inspectTestDirectory>>>();
  const commands = new Set<string>();
  const checked = new Set<string>();
  for (const file of options.changedFiles) {
    const extension = verificationExtension(file);
    if (!extension) continue;
    let dir = path.dirname(path.resolve(root, file));
    const key = dir + '\0' + extension;
    if (checked.has(key)) continue;
    checked.add(key);
    let covered = false;
    for (;;) {
      const rel = path.relative(root, dir).split(path.sep).join('/');
      if (path.isAbsolute(rel) || rel === '..' || rel.startsWith('../')) return [];
      if (!byDir.has(dir)) {
        if (byDir.size >= MAX_DISCOVERY_DIRS) return [];
        const actual = await fs.realpath(dir).catch(() => '');
        const outside = actual && path.relative(canonical, actual);
        if (outside && (path.isAbsolute(outside) || outside === '..' || outside.startsWith('..' + path.sep))) return [];
        byDir.set(dir, actual ? await inspectTestDirectory(dir, options.onWarning) : []);
      }
      const entry = byDir.get(dir)!.find(e => e.match.test('.' + extension));
      if (entry) {
        // Only interpolate normal folder names, never shell metacharacters or environment expansions.
        if (rel && (!/^[\p{L}\p{N}_.@/ -]+$/u.test(rel) || rel.trim() !== rel)) return [];
        const command = (rel ? 'cd "' + rel + '" && ' : '') + entry.command;
        if (command.length > MAX_VERIFICATION_COMMAND_LENGTH) return [];
        commands.add(command);
        covered = true;
        break;
      }
      if (dir === root) break;
      dir = path.dirname(dir);
    }
    // One passing subproject cannot attest to unrelated changes.
    if (!covered || commands.size > MAX_DISCOVERED_CHECKS) return [];
  }
  return [...commands].sort();
}

async function sample(file: string): Promise<string> {
  const handle = await fs.open(file, 'r').catch(() => undefined);
  if (!handle) return '';
  try {
    const buffer = Buffer.alloc(65536);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } catch { return ''; }
  finally { await handle.close(); }
}

async function inspectTestDirectory(root: string, onWarning?: ResolveVerificationPlanOptions['onWarning']) {
  const names = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const files = new Set(names.filter(e => e.isFile()).map(e => e.name));
  const has = (...names: string[]) => names.some(n => files.has(n));
  const entries: { match: RegExp; command: string }[] = [];
  const add = (match: RegExp, command: string) => entries.push({ match, command });
  const win = process.platform === 'win32';
  const js = files.has('package.json') ? await resolveNodeTestCommand(root, onWarning) : null;
  if (js) add(/\.(?:[cm]?[jt]sx?|vue|svelte)$/i, js);
  const isPythonTest = (file: string) => /^(?:test_.*|.*_test|tests?)\.py$/.test(file);
  const rootTests = [...files].filter(isPythonTest);
  const tests = names.some(e => e.name === 'tests' && e.isDirectory())
    ? (await fs.readdir(path.join(root, 'tests'), { withFileTypes: true }).catch(() => []))
      .filter(e => e.isFile() && isPythonTest(e.name)).map(e => path.join('tests', e.name)) : [];
  if (has('pytest.ini', 'conftest.py', 'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'tox.ini', 'Pipfile')
    || tests.length || (rootTests.length && path.basename(root) !== 'tests')) {
    const metadata = await Promise.all(['pyproject.toml', 'setup.cfg', 'requirements.txt', 'tox.ini'].map(f =>
      files.has(f) ? sample(path.join(root, f)) : ''));
    const pytest = has('pytest.ini', 'conftest.py') || metadata.some(s => /\bpytest\b/i.test(s));
    const cases = [...tests, ...rootTests];
    if (pytest || cases.length) {
      const venv = win ? '.venv/Scripts/python.exe' : '.venv/bin/python';
      const interpreter = (await fs.stat(path.join(root, venv)).catch(() => null))?.isFile()
        ? './' + venv : win ? 'python' : 'python3';
      const samples = pytest ? [] : await Promise.all(cases.slice(0, 6).map(f => sample(path.join(root, f))));
      const unittest = !pytest && samples.length && samples.every(s => /^\s*(?:from\s+unittest\b|import\s+unittest\b)/m.test(s));
      if (unittest && !cases.some(c => /_test\.py$/.test(c)) && !(tests.length && rootTests.length)) {
        add(/\.pyi?$/i, interpreter + ' -m unittest discover' + (tests.length ? ' -s tests' : ''));
      } else add(/\.pyi?$/i, interpreter + ' -m pytest -q');
    }
  }
  if (has('go.mod')) add(/\.go$/i, 'go test ./...');
  if (has('Cargo.toml')) add(/\.rs$/i, 'cargo test');
  if (has('pom.xml')) add(/\.(java|kt|scala|groovy)$/i, has(win ? 'mvnw.cmd' : 'mvnw') ? (win ? '.\\mvnw.cmd test' : './mvnw test') : 'mvn test');
  else if (has('build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts')) {
    add(/\.(java|kts?|scala|groovy)$/i, has(win ? 'gradlew.bat' : 'gradlew') ? (win ? '.\\gradlew.bat test' : './gradlew test') : 'gradle test');
  }
  if ([...files].filter(f => /\.slnx?$/i.test(f)).length === 1
    || [...files].filter(f => /\.[cf]sproj$/i.test(f)).length === 1) add(/\.[cf]s$/i, 'dotnet test');
  if (has('Package.swift')) add(/\.swift$/i, 'swift test');
  if (has('.rspec') && has('Gemfile')) add(/\.rb$/i, 'bundle exec rspec');
  if (has('phpunit.xml', 'phpunit.xml.dist')) add(/\.php$/i, 'php vendor/bin/phpunit');

  return entries;
}

async function resolveNodeTestCommand(
  workspaceRoot: string,
  onWarning?: (warning: VerificationPlanWarning) => void,
): Promise<string | null> {
  if (!workspaceRoot.trim()) return null;
  const manifestPath = path.join(workspaceRoot, 'package.json');
  let rawManifest: string;
  try {
    rawManifest = await fs.readFile(manifestPath, 'utf8');
  } catch (error) {
    if (!isMissingFileError(error)) {
      emitWarning(onWarning, warningFromError(
        'read_error',
        'package_manifest',
        manifestPath,
        error,
      ));
    }
    return null;
  }

  try {
    const packageJson = JSON.parse(rawManifest) as { scripts?: { test?: unknown }; packageManager?: unknown };
    if (
      !packageJson.scripts
      || typeof packageJson.scripts.test !== 'string'
      || !packageJson.scripts.test.trim()
      || /^echo\s+["']?Error: no test specified["']?\s*&&\s*exit\s+1\s*$/i.test(packageJson.scripts.test.trim())
    ) {
      return null;
    }
    // Never interpolate a manifest value into a shell command.
    const manager = typeof packageJson.packageManager === 'string'
      ? /^(npm|pnpm|yarn|bun)@\d[0-9a-zA-Z.+-]*$/.exec(packageJson.packageManager)?.[1] : undefined;
    if (manager) return manager + ' test';
  } catch (error) {
    emitWarning(onWarning, warningFromError(
      'malformed',
      'package_manifest',
      manifestPath,
      error,
    ));
    return null;
  }

  const lockfileCommands = [
    ['pnpm-lock.yaml', 'pnpm test'],
    ['yarn.lock', 'yarn test'],
    ['bun.lock', 'bun test'],
    ['bun.lockb', 'bun test'],
    ['package-lock.json', 'npm test'],
  ] as const;

  for (const [lockfile, command] of lockfileCommands) {
    const lockfilePath = path.join(workspaceRoot, lockfile);
    try {
      await fs.access(lockfilePath);
      return command;
    } catch (error) {
      if (!isMissingFileError(error)) {
        emitWarning(onWarning, warningFromError(
          'read_error',
          'lockfile',
          lockfilePath,
          error,
        ));
      }
    }
  }
  return 'npm test';
}

function emitWarning(
  onWarning: ((warning: VerificationPlanWarning) => void) | undefined,
  warning: VerificationPlanWarning,
): void {
  try {
    onWarning?.(warning);
  } catch {
    // 可观测回调不得改变解析器的 fallback 语义。
  }
}

function warningFromError(
  kind: VerificationPlanWarning['kind'],
  source: VerificationPlanWarning['source'],
  filePath: string,
  error: unknown,
): VerificationPlanWarning {
  const code = errorCode(error);
  return {
    kind,
    source,
    path: filePath,
    ...(code ? { code } : {}),
    message: error instanceof Error ? error.message : String(error),
  };
}

function errorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
}

function isMissingFileError(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
