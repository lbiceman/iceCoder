import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, lstatSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { WINDOWS_LAUNCHER } from './windows-launcher.js';
import { windowsSandboxCache, within } from './policy.js';

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex').slice(0,24);
}

function compiler() {
  const system = process.env.SystemRoot || 'C:\\Windows';
  const dir = path.join(system,'Microsoft.NET');
  for (const framework of ['Framework64','Framework']) {
    const csc = path.join(dir,framework,'v4.0.30319','csc.exe');
    if (existsSync(csc)) return csc;
  }
  throw Error('Windows 沙箱需要系统 .NET Framework 4.x 编译器，未在宿主机执行命令。');
}

// Stage a read-only copy of Node's runtime for AppContainer. NVM installations
// inside a private user profile are not otherwise accessible. Never grant a
// sandbox access to the original installation or to the launcher directory.
export function findWindowsNode(root: string, executable = process.execPath, search = process.env.PATH): string | undefined {
  // Electron runs the server with its own binary. Only stage a real Node
  // installation, never a relative PATH entry or a binary from the project.
  const paths = path.basename(executable).toLowerCase() === 'node.exe'
    ? [executable]
    : (search || '').split(';').map(dir => path.join(dir.trim().replace(/^"|"$/g, ''), 'node.exe'));
  for (const file of paths) {
    if (!/^[a-z]:\\/i.test(file)) continue;
    try {
      const real = realpathSync.native(file);
      if (!within(root, real) && lstatSync(real).isFile()) return real;
    } catch { /* PATH can contain stale locations */ }
  }
}

function stageNode(folder: string, node: string | undefined) {
  if (!node) return;
  const bin = path.join(folder,'bin');
  const source = path.dirname(node);
  mkdirSync(bin);
  copyFileSync(node,path.join(bin,'node.exe'));
  const npm = path.join(source,'node_modules','npm');
  if (existsSync(path.join(npm,'bin','npm-cli.js'))) {
    cpSync(npm,path.join(bin,'node_modules','npm'),{recursive:true,filter:file=>!lstatSync(file).isSymbolicLink()});
    for (const cmd of ['npm.cmd','npx.cmd']) {
      if (existsSync(path.join(source,cmd))) copyFileSync(path.join(source,cmd),path.join(bin,cmd));
    }
  }
}

export function windowsLaunch(root:string,cwd:string,command?:string) {
  const cache = windowsSandboxCache();
  const node = findWindowsNode(root);
  const key = digest(WINDOWS_LAUNCHER + (node ? node + lstatSync(node).mtimeMs : 'no-node'));
  const folder = path.join(cache,key);
  const file = path.join(folder,'sandbox.exe');
  if (!existsSync(file)) {
    mkdirSync(cache,{recursive:true});
    const stage = mkdtempSync(path.join(cache,'build-'));
    try {
      writeFileSync(path.join(stage,'launcher.cs'), WINDOWS_LAUNCHER);
      const r = spawnSync(compiler(),['/nologo','/target:exe','/out:sandbox.exe','launcher.cs'],{
        cwd:stage, windowsHide:true, timeout:30000, encoding:'utf8',
        env:{SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP},
      });
      if (r.status !== 0) throw Error('Windows 沙箱初始化失败。'+(r.error?.message || r.stdout || '').slice(0,300));
      stageNode(stage,node);
      try { renameSync(stage,folder); }
      catch (err) { if (!existsSync(file)) throw err; }
    } finally { rmSync(stage,{recursive:true,force:true,maxRetries:2}); }
  }
  const id = 'icecoder.' + digest(root.toLowerCase());
  const args = [root,cwd,id];
  if (command !== undefined) args.push(Buffer.from(command,'utf16le').toString('base64'));
  // taskkill and an interrupted ConPTY can terminate the launcher before
  // its finally block runs. A concurrent active lease prevents early cleanup.
  const cleanup = () => {
    if (!existsSync(path.join(cache,id+'.lock'))) return;
    const cleaner = spawn(file,[root,root,id,'--cleanup'],{
      cwd:folder,windowsHide:true,stdio:'ignore',env:{SystemRoot:process.env.SystemRoot},
    });
    cleaner.on('error',err=>console.warn('[sandbox] cleanup failed',err.message));
    cleaner.on('exit',code=>{ if(code) console.warn('[sandbox] cleanup failed',code); });
    cleaner.unref();
  };
  return {file,args,cwd:folder,cleanup};
}
