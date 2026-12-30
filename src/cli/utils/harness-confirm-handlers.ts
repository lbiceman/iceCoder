import { createInterface } from 'node:readline';
import type { ShellMandatoryConfirmRequest } from '../../harness/harness-permission-runtime.js';
import { c } from './terminal-ui.js';

export interface CliConfirmSpinner {
  stop: () => void;
}

let promptQueue = Promise.resolve();
function queuedConfirm(ask: () => Promise<boolean>, signal?: AbortSignal) {
  const next = promptQueue.then(() => signal?.aborted ? false : ask());
  promptQueue = next.then(() => {}, () => {});
  return next;
}

function promptYesNo(question: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const confirmRl = createInterface({ input: process.stdin, output: process.stdout });
    const cancel = () => confirmRl.close();
    signal?.addEventListener('abort', cancel, { once: true });
    confirmRl.once('close', () => {
      signal?.removeEventListener('abort', cancel);
      resolve(false);
    });
    confirmRl.question(question, (answer) => {
      resolve(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
      confirmRl.close();
    });
  });
}

/** 终端版普通工具确认（destructive / permission confirm）。 */
export function createCliOnConfirm(spinner?: CliConfirmSpinner) {
  return async (toolName: string, toolArgs: Record<string, unknown>, signal?: AbortSignal): Promise<boolean> => queuedConfirm(async () => {
    spinner?.stop();
    if (toolName === 'browser_screenshot') {
      return promptYesNo('将右侧浏览器可见区域发送给视觉模型？请先检查敏感信息。(y/N) ', signal);
    }
    if (toolName === 'recovery_receipt') {
      console.log('中断操作尚无可核对的回执', JSON.stringify(toolArgs, null, 2));
      return promptYesNo('已在外部核实所列操作全部完成？确认后将继续，不会重做。(y/N) ', signal);
    }
    if (toolName === 'mcp_input') {
      console.log('MCP 服务请求确认', JSON.stringify(toolArgs, null, 2));
      return promptYesNo('仅本次向该服务发送该字段为 true 并继续？(y/N) ', signal);
    }
    if (toolName === 'sandbox_access') {
      console.log('跨目录访问请求', JSON.stringify(toolArgs,null,2));
      return promptYesNo('仅允许本次访问？(y/N) ', signal);
    }
    const detail = toolName.includes('(') ? '' : ` (${JSON.stringify(toolArgs).substring(0, 80)})`;
    console.log(`\n${c.yellow}⚠ 需要确认: ${toolName}${detail}${c.reset}`);
    return promptYesNo(`${c.yellow}允许执行? (y/n) ${c.reset}`, signal);
  }, signal);
}

/** 终端版 Shell 确认（破坏性操作或工作区外写入）。跳过权限确认开启时不会走到这里。 */
export function createCliOnShellMandatoryConfirm(spinner?: CliConfirmSpinner) {
  return async (request: ShellMandatoryConfirmRequest, signal?: AbortSignal): Promise<boolean> => queuedConfirm(async () => {
    spinner?.stop();
    const lines = [
      `Session: ${request.sessionId}`,
      `命令: ${request.commandDisplay}`,
      `命中规则: ${request.risk.matchedPattern}`,
      `风险类别: ${request.risk.category}`,
      `影响: ${request.risk.impact}`,
    ];
    console.log(`\n${c.yellow}⚠ Shell 敏感命令确认${c.reset}`);
    console.log(lines.join('\n'));
    return promptYesNo(`${c.yellow}确认执行? (y/n) ${c.reset}`, signal);
  }, signal);
}
