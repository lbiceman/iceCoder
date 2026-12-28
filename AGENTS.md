## Windows 自动化测试

在 Windows 上自动运行测试、评测和构建时，保持后台静默，避免弹出控制台或抢占用户焦点。

- 使用 PowerShell 的 `Start-Process -WindowStyle Hidden` 直接启动 `node.exe`，将标准输出和错误分别重定向到临时日志，等待进程结束并检查退出码。
- 全量测试使用项目本地的 `node_modules/vitest/vitest.mjs --run --maxWorkers=3 --testTimeout=60000 --hookTimeout=60000`。运行其他脚本前先核对 `package.json`，保留必要的前置步骤。
- 浏览器自动化使用无头模式。新增非交互子进程时也要隐藏窗口，保留用户主动打开的应用内终端交互。
