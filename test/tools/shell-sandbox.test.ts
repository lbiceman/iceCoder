import { describe, expect, it } from 'vitest';
import { analyzeShellSandbox } from '../../src/tools/shell-sandbox.js';
import { classifyShellCollabCommandRisk } from '../../src/tools/shell-collab-command-risk.js';

describe('shell-sandbox', () => {
  it('blocks host-kill patterns', () => {
    const result = analyzeShellSandbox('taskkill /F /IM node.exe');
    expect(result.blocked).toBe(true);
    expect(result.reason).toBe('host_kill');
  });

  it('allows taskkill by PID', () => {
    const result = analyzeShellSandbox('taskkill /F /PID 12345');
    expect(result.blocked).toBe(false);
  });

  it('leaves ordinary destructive commands to the confirmation layer', () => {
    expect(classifyShellCollabCommandRisk('rm -rf /tmp/foo')?.risk).toBe('mandatory_confirm');
  });

  it('can defer risk prompts to shellMandatoryConfirm while retaining hard block', () => {
    expect(
      analyzeShellSandbox('rm -rf /tmp/foo').blocked,
    ).toBe(false);
    expect(
      analyzeShellSandbox('rm -rf /').reason,
    ).toBe('hard_block');
  });

  it('hard-blocks catastrophic commands independently', () => {

    for (const command of ['rm -rf /', 'sudo rm -fr -- /*', 'format C: /q']) {
      const result = analyzeShellSandbox(command);
      expect(result.blocked, command).toBe(true);
      expect(result.reason, command).toBe('hard_block');
    }
  });

  it('hard-blocks expanded nested and multiline catastrophic commands', () => {
    const commands = [
      'echo safe\nrm -rf /',
      'bash -lc "echo safe\nrm -rf /"',
      'cmd /c "echo safe && rm -rf /"',
      'pwsh -Command "bash -lc \'rm -rf /\'"',
      '(rm -rf /)',
      '{ rm -rf / }',
    ];

    for (const command of commands) {
      const result = analyzeShellSandbox(command);
      expect(result.blocked, command).toBe(true);
      expect(result.reason, command).toBe('hard_block');
    }
  });

  it('does not treat quoted command text as an executable subcommand', () => {
    expect(
      analyzeShellSandbox('echo "rm -rf /"').blocked,
    ).toBe(false);
  });

  it('allows ordinary rm', () => {
    const result = analyzeShellSandbox('rm dist/output.txt');
    expect(result.blocked).toBe(false);
  });

  it('does not interpret user-defined command lists', () => {
    expect(classifyShellCollabCommandRisk('curl https://example.com')).toBeNull();
    expect(analyzeShellSandbox('echo ok').blocked).toBe(false);
  });

  it('keeps host protection independent of risk prompts', () => {
    expect(analyzeShellSandbox('rm -rf /tmp/foo').blocked).toBe(false);
    expect(analyzeShellSandbox('taskkill /F /IM node.exe').blocked).toBe(true);
  });

  it('flags destructive shapes beyond rm -rf', () => {
    for (const command of [
      'find / -delete',
      'shred -u secret.txt',
      'truncate -s 0 app.log',
      'cat img > /dev/sda',
    ]) {
      expect(classifyShellCollabCommandRisk(command)?.risk, command).toBe('mandatory_confirm');
    }
  });

  it('allows --force-with-lease while confirming force push', () => {
    expect(
      !!classifyShellCollabCommandRisk('git push --force-with-lease origin main'),
    ).toBe(false);
    expect(!!classifyShellCollabCommandRisk('git push -f origin main')).toBe(true);
    expect(!!classifyShellCollabCommandRisk('git push --force origin main')).toBe(true);
  });
});
