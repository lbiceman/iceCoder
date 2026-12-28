import { spawn } from 'node:child_process';
import type { IPty } from 'node-pty';
import type { ShellLaunch } from './launch.js';

export const accountTerminals = new WeakSet<IPty>();

// The account worker owns the console. Never attach it to a host user PTY.
export function accountPty(input: ShellLaunch, cols: number, rows: number): IPty {
  const child = spawn(input.file, input.args, {
    stdio: 'pipe', windowsHide: true, cwd: input.cwd,
    env: { ...input.env, ICE_TERMINAL_SIZE: cols + ',' + rows },
  });
  const data = new Set<(text: string) => void>();
  const exit = new Set<(result: {exitCode: number}) => void>();
  const emit = (text:string) => { for (const fn of data) fn(text); };
  child.stdout.setEncoding('utf8').on('data',emit);
  child.stderr.setEncoding('utf8').on('data',emit);
  child.on('error', error => emit(error.message));
  child.stdin.on('error', () => child.kill());
  child.once('close', code => { for (const fn of exit) fn({exitCode: code ?? 125}); });
  if (!child.pid) throw Error('无法启动 Windows 沙箱控制台。');
  const terminal: IPty = {
    pid:child.pid, process:input.file, handleFlowControl:false,
    get cols() { return cols; }, get rows() { return rows; },
    onData(fn) { data.add(fn); return { dispose:()=>data.delete(fn) }; },
    onExit(fn) { exit.add(fn); return { dispose:()=>exit.delete(fn) }; },
    resize(w,h) { cols=w; rows=h; child.stdin.write('r'+w+','+h+'\n'); },
    write(value) { child.stdin.write('d'+Buffer.from(value).toString('base64')+'\n'); },
    clear() { /* xterm handles clear */ },
    kill() { child.kill(); },
    pause() { child.stdout.pause(); },
    resume() { child.stdout.resume(); },
  };
  accountTerminals.add(terminal);
  return terminal;
}
