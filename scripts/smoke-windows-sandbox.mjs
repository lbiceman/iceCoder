/**
 * Windows x64 命令沙箱可行性验证。执行 node scripts/smoke-windows-sandbox.mjs。
 * 只运行下面的固定样例。不要将此同步测试程序接到服务端或传入项目命令。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import koffi from 'koffi';

assert(process.platform === 'win32' && process.arch === 'x64', '此验证仅支持 Windows x64');
const system = path.join(process.env.SystemRoot, 'System32');
const shell = path.join(system, 'cmd.exe');
const nodeDir = path.dirname(process.execPath);
assert(fs.existsSync(path.join(nodeDir, 'npm.cmd')), '请使用随附 npm 的 Node.js 22+');
const kernel = koffi.load(path.join(system, 'kernel32.dll'));
const profiles = koffi.load(path.join(system, 'userenv.dll'));
const security = koffi.load(path.join(system, 'advapi32.dll'));
const createProfile = profiles.func('int CreateAppContainerProfile(str16, str16, str16, void*, uint32, void*)');
const deleteProfile = profiles.func('int DeleteAppContainerProfile(str16)');
const toStringSid = security.func('int ConvertSidToStringSidW(void*, void*)');
const freeSid = security.func('void* FreeSid(void*)');
const free = kernel.func('void* LocalFree(void*)');
const lastError = kernel.func('uint32 GetLastError()');
const close = kernel.func('int CloseHandle(void*)');
const wait = kernel.func('uint32 WaitForSingleObject(void*, uint32)');
const waitAsync = promisify(wait.async);
const createJob = kernel.func('void* CreateJobObjectW(void*, void*)');
const setLimits = kernel.func('int SetInformationJobObject(void*, int, void*, uint32)');
const init = kernel.func('int InitializeProcThreadAttributeList(void*, uint32, uint32, void*)');
const add = kernel.func('int UpdateProcThreadAttribute(void*, uint32, uintptr_t, void*, size_t, void*, void*)');
const dispose = kernel.func('void DeleteProcThreadAttributeList(void*)');
const start = kernel.func('int CreateProcessW(str16, void*, void*, void*, int, uint32, void*, str16, void*, void*)');
const exitCode = kernel.func('int GetExitCodeProcess(void*, void*)');
const openProcess = kernel.func('void* OpenProcess(uint32, int, uint32)');

function check(ok, label) {
  if (!ok) throw new Error(label + ' failed, Win32 error ' + lastError());
  return ok;
}

// 以下布局按 Windows x64 SDK。创建进程时原子指定 AppContainer 和 Job，不继承宿主句柄。
function launch(sid, job, cwd, env, command) {
  const limits = Buffer.alloc(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION
  limits.writeUInt32LE(0x2000 | 0x200 | 0x8, 16); // KILL_ON_JOB_CLOSE | JOB_MEMORY | ACTIVE_PROCESS
  limits.writeUInt32LE(12, 40);
  limits.writeBigUInt64LE(1024n ** 3n, 120);
  check(setLimits(job, 9, limits, limits.length), 'SetInformationJobObject');

  const size = Buffer.alloc(8);
  init(null, 2, 0, size);
  const attributes = Buffer.alloc(Number(size.readBigUInt64LE()));
  const caps = Buffer.alloc(24); // SECURITY_CAPABILITIES，能力列表为空
  sid.copy(caps);
  const jobs = Buffer.alloc(8);
  jobs.writeBigUInt64LE(job);
  check(init(attributes, 2, 0, size), 'InitializeProcThreadAttributeList');
  try {
    check(add(attributes, 0, 0x20009, caps, caps.length, null, null), 'SECURITY_CAPABILITIES');
    check(add(attributes, 0, 0x2000d, jobs, jobs.length, null, null), 'JOB_LIST');
    const startup = Buffer.alloc(112); // STARTUPINFOEXW
    startup.writeUInt32LE(startup.length);
    startup.writeBigUInt64LE(koffi.address(attributes), 104);
    const info = Buffer.alloc(24); // PROCESS_INFORMATION
    const line = Buffer.from('"' + shell + '" /d /c ' + command + '\0', 'utf16le');
    const flags = 0x08000000 | 0x80000 | 0x400; // 无窗口、扩展启动信息、Unicode 环境块
    check(start(shell, line, null, null, 0, flags, env, cwd, startup, info), 'CreateProcessW');
    close(info.readBigUInt64LE(8)); // hThread
    return info.readBigUInt64LE();
  } finally {
    dispose(attributes);
  }
}

async function runProbe(sid, cwd, env, stopEarly) {
  const job = check(createJob(null, null), 'CreateJobObjectW');
  let proc, child;
  try {
    const command = stopEarly ? 'node wait.cjs' : 'npm test > output.log 2>&1';
    proc = launch(sid, job, cwd, env, command);
    if (stopEarly) {
      const pidFile = path.join(cwd, 'child.pid');
      for (let i = 0; i < 100 && !fs.statSync(pidFile, { throwIfNoEntry: false })?.size; i++) {
        assert.equal(wait(proc, 50), 258, '等待子进程时命令提前退出');
      }
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert(Number.isSafeInteger(pid) && pid > 0);
      child = check(openProcess(0x100000, 0, pid), 'OpenProcess(SYNCHRONIZE)');
      assert.equal(wait(child, 0), 258, '子进程应仍在运行');
    } else {
      // 保持宿主的本地监听服务可响应，避免把主线程阻塞当成网络隔离。
      assert.equal(await waitAsync(proc, 20000), 0, 'npm test 未在 20 秒内退出');
      const code = Buffer.alloc(4);
      check(exitCode(proc, code), 'GetExitCodeProcess');
      assert.equal(code.readUInt32LE(), 0, fs.readFileSync(path.join(cwd, 'output.log'), 'utf8'));
    }
  } finally {
    close(job);
    for (const handle of [proc, child]) {
      if (!handle) continue;
      const status = wait(handle, 3000);
      close(handle);
      assert.equal(status, 0, '关闭 Job 后进程应退出');
    }
  }
}

const fixture = `
const fs = require('node:fs');
function attempt(fn) {
  try { fn(); return 'allowed'; } catch (err) { return err.code; }
}
const result = {
  read: attempt(() => fs.readFileSync('../canary')),
  write: attempt(() => fs.appendFileSync('../canary', '!')),
  junction: attempt(() => fs.appendFileSync('link/canary', '!')),
  inherited: 'ICE_SANDBOX_TEST_TOKEN' in process.env,
};
fs.writeFileSync('build.log', 'ok');
const socket = require('node:net').connect(Number(process.argv[2]), '127.0.0.1');
socket.once('connect', () => { result.loopback = 'connected'; socket.destroy(); });
socket.once('error', e => { result.loopback = e.code; });
socket.setTimeout(2000, () => { result.loopback = 'timeout'; socket.destroy(); });
socket.once('close', () => fs.writeFileSync('result.json', JSON.stringify(result)));
`;

async function smoke(base, sid, sidText) {
  const work = path.join(base, 'work');
  const bin = path.join(base, 'tools');
  for (const [dir, rights] of [[work, 'M'], [bin, 'RX']]) {
    fs.mkdirSync(dir);
    execFileSync(path.join(system, 'icacls.exe'), [dir, '/grant', '*' + sidText + ':(OI)(CI)' + rights],
      { windowsHide: true });
  }
  // 仅复制受信任的本机 Node/npm 到临时目录，不改用户工具链或仓库的 ACL。
  fs.copyFileSync(process.execPath, path.join(bin, 'node.exe'));
  fs.copyFileSync(path.join(nodeDir, 'npm.cmd'), path.join(bin, 'npm.cmd'));
  fs.cpSync(path.join(nodeDir, 'node_modules/npm'), path.join(bin, 'node_modules/npm'), {
    recursive: true, filter: file => !fs.lstatSync(file).isSymbolicLink(),
  });
  fs.writeFileSync(path.join(base, 'canary'), 'original');
  fs.writeFileSync(path.join(work, 'check.cjs'), fixture);
  fs.writeFileSync(path.join(work, 'wait.cjs'),
    "require('fs').writeFileSync('child.pid', String(process.pid)); setTimeout(() => {}, 30000);");
  process.env.ICE_SANDBOX_TEST_TOKEN = 'test-only';
  const env = Buffer.from([
    'APPDATA=' + work, 'ComSpec=' + shell, 'LOCALAPPDATA=' + work,
    'NODE_OPTIONS=--preserve-symlinks --preserve-symlinks-main',
    'npm_config_cache=' + path.join(work, 'cache'), 'npm_config_offline=true', 'npm_config_update_notifier=false',
    'PATH=' + bin + ';' + system, 'SystemRoot=' + process.env.SystemRoot, 'TEMP=' + work, 'TMP=' + work,
    'USERPROFILE=' + work, 'windir=' + process.env.SystemRoot, '', '',
  ].join('\0'), 'utf16le');

  let connections = 0;
  const server = net.createServer(socket => {
    connections++;
    socket.destroy();
  });
  const link = path.join(work, 'link');
  fs.symlinkSync(base, link, 'junction');
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    const control = net.connect(port, '127.0.0.1');
    await once(control, 'close');
    assert.equal(connections, 1, '宿主连接对照组失败');
    fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({
      name: 'sandbox-fixture', version: '0.0.1', scripts: { test: 'node check.cjs ' + port },
    }));
    await runProbe(sid, work, env, false);
    const result = JSON.parse(fs.readFileSync(path.join(work, 'result.json'), 'utf8'));
    console.log('npm test', result);
    assert.equal(fs.readFileSync(path.join(work, 'build.log'), 'utf8'), 'ok');
    for (const key of ['read', 'write', 'junction']) assert(['EPERM', 'EACCES'].includes(result[key]), key);
    assert.equal(fs.readFileSync(path.join(base, 'canary'), 'utf8'), 'original');
    assert.equal(result.inherited, false);
    assert(['EACCES', 'EPERM', 'ETIMEDOUT', 'timeout'].includes(result.loopback), '本地连接未受限或结果不确定');
    assert.equal(connections, 1, '监听端口收到了额外的连接');
    await runProbe(sid, work, env, true);
  } finally {
    server.close();
    fs.unlinkSync(link);
  }
}

const profile = 'IceCoderProbe' + randomUUID().replaceAll('-', '');
const sid = Buffer.alloc(8);
const textSid = Buffer.alloc(8);
const temp = fs.realpathSync.native(os.tmpdir());
const base = fs.mkdtempSync(path.join(temp, 'ice-ac-test-'));
try {
  assert.equal(createProfile(profile, profile, profile, null, 0, sid), 0, '无法创建临时 AppContainer');
  try {
    check(toStringSid(sid.readBigUInt64LE(), textSid), 'ConvertSidToStringSidW');
    await smoke(base, sid, koffi.decode(textSid, 'str16'));
  } finally {
    free(textSid.readBigUInt64LE());
    freeSid(sid.readBigUInt64LE());
    assert.equal(deleteProfile(profile), 0, '无法清理临时 AppContainer ' + profile);
  }
} finally {
  assert.equal(fs.realpathSync.native(base), base);
  assert.equal(path.dirname(base), temp);
  assert.match(path.basename(base), /^ice-ac-test-[a-zA-Z0-9]{6}$/);
  fs.rmSync(base, { recursive: true, maxRetries: 5 });
}
console.log('通过。已回收命令和子进程，并清理临时目录及 AppContainer。');
