import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const options = { windowsHide: true, timeout: 5000 };
let sid: Promise<string> | undefined;

async function currentSid() {
  const { stdout } = await promisify(execFile)(path.join(system32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options);
  const match = stdout.match(/"(S-1-[0-9-]+)"\s*$/i);
  if (!match) throw new Error('无法识别当前 Windows 用户。');
  return match[1];
}

export function accessDenied(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EACCES' || code === 'EPERM';
}

// Only called on iceCoder-owned targets. Never grant access through a link,
// a UNC path, a drive root or a general user/system folder.
export async function repairTarget(target: string, directory: boolean) {
  const resolved = path.resolve(target);
  if (!/^[a-z]:\\/i.test(resolved) || /[*?]/.test(resolved) || resolved.slice(2).includes(':')) return;
  const protectedRoots = [path.parse(resolved).root, os.homedir(), process.env.APPDATA, process.env.LOCALAPPDATA,
    process.env.USERPROFILE, process.env.PUBLIC, process.env.ProgramData, os.tmpdir()];
  if (protectedRoots.some(root => root && !path.relative(root, resolved))) return;
  if (directory && ['Documents', 'Desktop', 'Downloads', 'Pictures', 'Music', 'Videos', 'AppData']
    .some(name => !path.relative(path.join(os.homedir(), name), resolved))) return;
  for (const base of [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
    if (!base) continue;
    const rel = path.relative(base, resolved);
    if (!path.isAbsolute(rel) && !rel.startsWith('..')) return;
  }
  const stat = await fs.lstat(resolved);
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) return;
  if (path.relative(resolved, await fs.realpath(resolved))) return;
  return stat;
}

/** Never replace the DACL, take ownership, recurse, or request elevation. */
export async function grantDataModify(target: string, directory = false) {
  if (process.platform !== 'win32') return false;
  const before = await repairTarget(target, directory);
  if (!before) return false;
  const identity = await (sid ??= currentSid().catch(error => { sid = undefined; throw error; }));
  const now = await repairTarget(target, directory);
  if (!now || now.dev !== before.dev || now.ino !== before.ino) return false;
  await promisify(execFile)(path.join(system32, 'icacls.exe'), [path.resolve(target), '/grant', '*' + identity + ':M', '/L'], options);
  return true;
}

// Atomic replacement needs DELETE as well as read/write. Request a handle
// with OPEN_EXISTING and full sharing. Never truncate, rename or delete it.
async function loadAccessProbe() {
  const { default: koffi } = await import('koffi');
  const kernel = koffi.load('kernel32.dll');
  const open = kernel.func('intptr_t __stdcall CreateFileW(const char16_t *, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)');
  const lastError = kernel.func('uint32_t __stdcall GetLastError()');
  const close = kernel.func('int __stdcall CloseHandle(intptr_t)');
  return (file: string) => {
    const handle = open(path.toNamespacedPath(file), 0x10003, 7, null, 3, 0x200000, null);
    if (handle !== -1) { close(handle); return; }
    const error = lastError();
    const code = error === 5 ? 'EACCES' : error === 32 || error === 33 ? 'EBUSY' :
      error === 2 || error === 3 ? 'ENOENT' : 'EIO';
    throw Object.assign(new Error(`Windows file access check failed (${error})`), { code });
  };
}
let accessProbe: Promise<((file: string) => void) | null> | undefined;

/** A directory probe does not tell us whether an old config can be replaced. */
export async function prepareDataFile(file: string) {
  if (process.platform !== 'win32') return 'skipped';
  async function check() {
    const stat = await repairTarget(file, false);
    if (!stat) return 'skipped';
    const readonly = !(stat.mode & 0o200);
    if (readonly) await fs.chmod(file, stat.mode | 0o200);
    const probe = await (accessProbe ??= loadAccessProbe().catch(() => null));
    if (probe) probe(file);
    else await (await fs.open(file, 'r+')).close();
    return readonly ? 'repaired' : 'ok';
  }
  try {
    return await check();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    if (!accessDenied(error) || !await grantDataModify(file)) throw error;
    if (await check() === 'skipped') throw error;
    return 'repaired';
  }
}

/** Only recover known data files. General atomic writes also serve workspace
 * restores and must never change permissions on arbitrary project files. */
export function isRuntimeFile(file: string) {
  const target = path.resolve(file);
  const env = process.env;
  if ([env.ICE_CONFIG_PATH, env.ICE_MCP_CONFIG_PATH, env.ICE_SYSTEM_PROMPT_PATH, env.ICE_TOKEN_USAGE_LOG]
    .some(value => value && !path.relative(value, target))) return true;
  if (env.ICE_DATA_DIR && !path.relative(env.ICE_DATA_DIR, path.dirname(target)) &&
      /^(config\.json|mcp\.json|system-prompt\.md|user-rules\.json|scheduled-tasks\.json|todos\.json)$/i.test(path.basename(target))) return true;
  const roots = [env.ICE_SESSIONS_DIR, env.ICE_MEMORY_DIR, env.ICE_USER_MEMORY_DIR, env.ICE_AGENTS_DIR, env.ICE_SKILLS_DIR];
  if (env.ICE_DATA_DIR) {
    for (const child of ['sessions','memory','runtime','memory-files','user-memory','agents','skills','todo-files']) {
      roots.push(path.join(env.ICE_DATA_DIR, child));
    }
  }
  return roots.some(root => {
    if (!root || path.parse(path.resolve(root)).root === path.resolve(root) || !path.relative(root, os.homedir())) return false;
    const relative = path.relative(root, target);
    return !!relative && !path.isAbsolute(relative) && !relative.startsWith('..');
  });
}
