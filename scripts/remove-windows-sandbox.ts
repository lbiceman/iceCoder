import { hasWindowsSandboxAccount, removeWindowsSandbox } from '../src/tools/sandbox/windows-setup.js';

const confirm = process.argv.length === 3 && process.argv[2] === '--confirm';
if (!hasWindowsSandboxAccount()) {
  console.log('未检测到当前 Windows 用户的 iceCoder 沙箱账户。');
} else if (!await removeWindowsSandbox(confirm).catch(() => false)) {
  console.error('无法完成操作。请关闭 iceCoder 和所有沙箱进程，检查账户、用户组和管理员权限。');
  process.exitCode = 1;
} else if (confirm) {
  console.log('已移除 iceCoder 沙箱账户、专用组、网络规则和凭据。项目文件和本地缓存未删除。');
} else {
  console.log('已核对 iceCoder 专用账户和用户组，未作修改。退出 iceCoder 后，运行 npm run sandbox:remove -- --confirm 可移除账户、专用组、网络规则和凭据。');
}
