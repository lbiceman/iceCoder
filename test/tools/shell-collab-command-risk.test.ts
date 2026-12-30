import { describe, expect, it } from 'vitest';
import {
  classifyShellCollabCommandRisk,
  collectShellCommandSegments,
  normalizeShellCommand,
  splitCompoundShellCommands,
} from '../../src/tools/shell-collab-command-risk.js';

describe('shell-collab-command-risk', () => {
  it('T28: matches destructive commands', () => {
    for (const command of ['rm -rf /tmp/x', 'git reset --hard', 'DROP TABLE users']) {
      const risk = classifyShellCollabCommandRisk(command);
      expect(risk, command).not.toBeNull();
      expect(risk?.risk).toBe('mandatory_confirm');
      expect(risk?.matchedPattern).toBeTruthy();
      expect(risk?.normalized).toBe(normalizeShellCommand(command));
    }
  });

  it('T37: returns null when command does not match a destructive action', () => {

    expect(classifyShellCollabCommandRisk('chmod 755 file')).toBeNull();
    expect(classifyShellCollabCommandRisk('systemctl status nginx')).toBeNull();
  });

  it('T33: detects nested and compound commands', () => {
    const nested = classifyShellCollabCommandRisk('bash -c "git reset --hard"');
    expect(nested).not.toBeNull();
    expect(nested?.matchedPattern).toMatch(/git/);

    const compound = classifyShellCollabCommandRisk('echo ok && rm -rf /tmp/x');
    expect(compound).not.toBeNull();
    expect(compound?.matchedPattern).toMatch(/rm/);
  });

  it('applies anchored rules to newline and -lc payload segments', () => {
    const patterns = [/^rm\s+-rf/i];

    expect(classifyShellCollabCommandRisk('echo ok\nrm -rf /tmp/x', { patterns })).not.toBeNull();
    expect(classifyShellCollabCommandRisk(
      'bash -lc "echo ok\nrm -rf /tmp/x"',
      { patterns },
    )).not.toBeNull();
    expect(classifyShellCollabCommandRisk(
      'pwsh -Command "bash -lc \'rm -rf /tmp/x\'"',
      { patterns },
    )).not.toBeNull();
    expect(classifyShellCollabCommandRisk('echo "rm -rf /tmp/x"', { patterns })).toBeNull();
  });

  it('splitCompoundShellCommands is quote-aware', () => {
    expect(splitCompoundShellCommands('echo "a;b" && rm -rf /tmp/x')).toEqual([
      'echo "a;b"',
      'rm -rf /tmp/x',
    ]);
  });

  it('collectShellCommandSegments expands bash -c payloads', () => {
    const segments = collectShellCommandSegments('bash -c "git reset --hard"');
    expect(segments.some(s => /git reset --hard/i.test(s))).toBe(true);
  });

  it('keeps deletion prompts independent of the isolation switch', () => {
    expect(classifyShellCollabCommandRisk('rm -rf /tmp/x')?.risk).toBe('mandatory_confirm');
  });
});
