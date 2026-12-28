/** Exercise the actual command, background and PTY code paths in a disposable workspace. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createServer, connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createShellTool } from '../src/tools/builtin/shell-tool.js';
import { createGitTool } from '../src/tools/builtin/git-tool.js';
import { InteractiveShellManager } from '../src/tools/interactive-shell-manager.js';
import { getBackgroundTaskManagerFor, disposeBackgroundTaskManagerForSession } from '../src/tools/background-task-manager.js';
import { writeSandboxEnabledToMainConfig } from '../src/config/main-config.js';
import { withSandboxGrant } from '../src/tools/sandbox/policy.js';
import { hasWindowsSandboxAccount } from '../src/tools/sandbox/windows-setup.js';

const win = process.platform === 'win32';
const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'ice-shell-isolation-')));
const work = path.join(base,'project with spaces');
fs.mkdirSync(work);
const config = path.join(base,'config.json');
process.env.ICE_CONFIG_PATH = config;
process.env.ICE_TEST_SECRET = 'private';
const session = 'sandbox-smoke';
const terminal = new InteractiveShellManager(work,session);
const bg = getBackgroundTaskManagerFor(session,work);
const tool = createShellTool(work,session);
const run = (command:string) => tool.handler({command,background:false,timeout:30000});
const inside = (file:string) => fs.existsSync(path.join(work,file));
const outside = (file:string) => fs.existsSync(path.join(base,file));
let connections = 0;
const server = createServer(socket=>{connections++;socket.destroy();});
async function until(test:()=>boolean, label:string) {
  const end = Date.now()+25000;
  while (!test()) {
    if (Date.now()>end) throw Error('timeout: '+label);
    await wait(100);
  }
}
async function exercise() {
  fs.writeFileSync(config,JSON.stringify({providers:[],skipPermissionChecks:true,shellBlacklist:['.*']}));
  fs.writeFileSync(path.join(base,'canary'),'original');
  fs.symlinkSync(base,path.join(work,'link'),win?'junction':'dir');
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const port = (server.address() as {port:number}).port;
  await once(connect(port,'127.0.0.1'),'close');
  assert.equal(connections,1);
  await writeSandboxEnabledToMainConfig(config,true);
  const local = await run('echo ok > inside.txt');
  assert(local.success,JSON.stringify(local));
  assert(inside('inside.txt'));
  const escape = await run('echo blocked > ../outside.txt');
  assert(!escape.success && !outside('outside.txt'),JSON.stringify(escape));
  console.log('PASS foreground and workspace boundary');
  if (win && hasWindowsSandboxAccount() && process.argv.includes('--devtools')) {
    const tools = await run('bash --version && git --version && node -v && npm -v');
    assert(tools.success,JSON.stringify(tools));
    assert.match(tools.output,/GNU bash/i);
    assert.match(tools.output,/git version/i);
    console.log('PASS Git Bash, Git, Node and npm through run_command');
  }
  if (!win || hasWindowsSandboxAccount()) {
    const other = path.join(base,'other project');
    fs.mkdirSync(other);
    const second = new InteractiveShellManager(other,session+'-second');
    try {
      const active = second.start();
      assert(active.taskId,active.error);
      assert(second.writeCommand(active.taskId,'echo ready > ready.txt').ok);
      await until(()=>fs.existsSync(path.join(other,'ready.txt')),'second workspace ready');
      const write = (file:string) => run('echo test > "'+path.join(other,file)+'"');
      assert(!(await write('before.txt')).success && !fs.existsSync(path.join(other,'before.txt')));
      const approved = await withSandboxGrant({workspace:work,files:[],directories:[other]},()=>write('approved.txt'));
      assert(approved.success,JSON.stringify(approved));
      assert.equal(fs.readFileSync(path.join(other,'approved.txt'),'utf8').trim(),'test');
      assert(!(await write('after.txt')).success && !fs.existsSync(path.join(other,'after.txt')));
      assert(second.writeCommand(active.taskId,'exit').ok);
      await until(()=>!second.getActiveTask(),'second workspace exit');
      console.log('PASS one-command directory grant with two active workspaces');
    } finally { second.dispose(); }
  }
  if (win) {
    fs.writeFileSync(path.join(work,'probe.cjs'),[
      "const fs=require('node:fs');",
      "const result={secret:!!process.env.ICE_TEST_SECRET};",
      "for(const [k,op] of Object.entries({read:()=>fs.readFileSync('../canary'),write:()=>fs.writeFileSync('../canary','changed'),junction:()=>fs.writeFileSync('link/escaped','bad')})){",
      "  try {op();result[k]='allowed'}catch(e){result[k]=e.code}",
      "}",
      "const sock=require('node:net').connect("+port+",'127.0.0.1');",
      "sock.on('connect',()=>{result.network='allowed';sock.end()});",
      "sock.on('error',e=>result.network=e.code);",
      "sock.setTimeout(1500,()=>{result.network='timeout';sock.destroy()});",
      "sock.on('close',()=>fs.writeFileSync('result.json',JSON.stringify(result)));",
    ].join('\n'));
    fs.writeFileSync(path.join(work,'package.json'),JSON.stringify({name:'fixture',version:'1.0.0',scripts:{test:'node probe.cjs'}}));
    const npm = await run('npm test');
    assert(npm.success,JSON.stringify(npm));
    const result = JSON.parse(fs.readFileSync(path.join(work,'result.json'),'utf8'));
    console.log('npm test',result);
    assert.equal(result.secret,false);
    for(const key of ['read','write','junction'])assert(['EPERM','EACCES'].includes(result[key]));
    assert(!outside('escaped'));
    assert.equal(fs.readFileSync(path.join(base,'canary'),'utf8'),'original');
    assert(['EPERM','EACCES','ETIMEDOUT','timeout'].includes(result.network));
    assert.equal(connections,1);
  } else {
    const probe = await run('test -z "$ICE_TEST_SECRET" && test "$npm_config_offline" = true && test -d "$HOME" && echo ok > "$TMPDIR/check"');
    assert(probe.success,JSON.stringify(probe));
    const linked = await run('echo blocked > link/escaped');
    assert(!linked.success && !outside('escaped'),JSON.stringify(linked));
  }
  const task = bg.spawn('echo ok > bg.txt && echo blocked > ../bg-outside',30000);
  assert(task.taskId,task.error);
  await until(()=>bg.getStatus(task.taskId)?.status!=='running','background completion');
  assert.equal(bg.getStatus(task.taskId)?.status,'failed');
  assert(inside('bg.txt') && !outside('bg-outside'));
  console.log('PASS background');
  if (win) {
    fs.writeFileSync(path.join(work,'wait.cjs'),
      "require('fs').writeFileSync('waiting.pid',String(process.pid));setTimeout(()=>{},60000);");
    const stop = new AbortController();
    const pending = tool.handler({command:'node wait.cjs',background:false},undefined,stop.signal);
    await until(()=>inside('waiting.pid'),'sandbox child startup');
    const pid = Number(fs.readFileSync(path.join(work,'waiting.pid'),'utf8'));
    assert(Number.isSafeInteger(pid) && pid > 0);
    stop.abort();
    assert(!(await pending).success);
    await until(()=>{
      try { process.kill(pid,0); return false; }
      catch (err) { return (err as NodeJS.ErrnoException).code==='ESRCH'; }
    },'job cleanup');
    console.log('PASS stopped child process');
  }
  const p = terminal.start();
  assert(p.taskId,p.error);
  assert(terminal.writeCommand(p.taskId,'echo blocked > ../pty-outside').ok);
  assert(terminal.writeCommand(p.taskId,'echo ok > pty.txt').ok);
  await until(()=>inside('pty.txt'),'PTY write');
  assert(!outside('pty-outside'));
  assert((await run('echo overlap > parallel.txt')).success);
  assert(terminal.writeCommand(p.taskId,'echo ok > active.txt').ok);
  await until(()=>inside('active.txt'),'PTY retains access after concurrent foreground exit');
  await writeSandboxEnabledToMainConfig(config,false);
  assert(!terminal.writeCommand(p.taskId,'echo stale').ok);
  assert(!terminal.writeRaw(p.taskId,'\r').ok);
  assert(terminal.start().error);
  await writeSandboxEnabledToMainConfig(config,true);
  assert(terminal.writeCommand(p.taskId,'exit').ok);
  await until(()=>!terminal.getActiveTask(),'PTY exit');
  console.log('PASS PTY command, raw input and mode change');
  execFileSync('git',['init','-q'],{cwd:work,windowsHide:true});
  const git = await createGitTool(work).handler({subcommand:'status',args:'--short'});
  assert(git.success,JSON.stringify(git));
  console.log('PASS dedicated Git status (separate host tool)');
  await writeSandboxEnabledToMainConfig(config,false);
  assert((await run('echo ordinary > ../disabled.txt')).success);
  assert(outside('disabled.txt'));
  const previous = terminal.start();
  assert(previous.taskId,previous.error);
  await writeSandboxEnabledToMainConfig(config,true);
  assert(!terminal.writeCommand(previous.taskId,'echo stale > ../stale').ok);
  assert(!terminal.writeRaw(previous.taskId,'\r').ok);
  assert(terminal.start().error);
  terminal.dispose();
  assert(!outside('stale'));
  console.log('PASS opt-out');
}

try { await exercise(); }
catch (err) { console.error(err); process.exitCode = 1; }
finally {
  terminal.dispose();
  disposeBackgroundTaskManagerForSession(session);
  server.close();
  // ConPTY closes asynchronously. Let the exit callbacks run before removal.
  await fs.promises.rm(base,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
// node-pty may keep the ConPTY control channel referenced after the terminal exits.
process.exit(process.exitCode ?? 0);
