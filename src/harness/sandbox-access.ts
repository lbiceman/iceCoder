import { existsSync, lstatSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ToolCall } from '../llm/types.js';
import { resolveMainConfigPath } from '../config/main-config.js';
import { findOutsideWorkspaceWrites } from '../tools/shell-outside-write.js';
import { redactShellCommandForDisplay } from '../tools/shell-collab-command-risk.js';
import { physicalPath, sandboxEnabled, sandboxRoot, within, type SandboxGrant } from '../tools/sandbox/policy.js';

const files = new Set(['read_file','file_info','write_file','append_file','edit_file','patch_file','batch_edit_file','fs_operation']);

function validateTarget(target: string, root: string, directory: boolean) {
  if (/[\x00-\x1f*?\u202a-\u202e\u2066-\u2069]/.test(target) || (process.platform === 'win32' &&
    (!/^[a-z]:\\/i.test(target) || target.slice(2).includes(':') || /[. ](?:\\|$)/.test(target)))) throw Error('不支持的授权路径。');
  if (physicalPath(target) !== target || within(target,root)) throw Error('无法授权目录链接或工作区的上级目录。');
  if (existsSync(target)) {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink>1)) throw Error('无法授权链接文件。');
  }
  const protectedPaths = [resolveMainConfigPath(), process.env.ICE_DATA_DIR, process.env.ICE_SESSIONS_DIR,
    process.env.SystemRoot, ...['.ssh','.aws','.codex','.iceCoder','.gnupg'].map(name=>path.join(homedir(),name))];
  if (protectedPaths.some(p=>p && (within(p,target) || within(target,p)))) throw Error('不能授权宿主配置或系统目录。');
  if (directory) sandboxRoot(target);
}

export function planSandboxAccess(tc:ToolCall, workspace:string, signal?:AbortSignal) {
  if ((!files.has(tc.name) && tc.name !== 'run_command') || !sandboxEnabled()) return;
  const root = path.resolve(workspace);
  const args = tc.arguments as Record<string,unknown>;
  const command = tc.name === 'run_command' ? String(args.command ?? args.cmd ?? '') : '';
  const grant: SandboxGrant = { workspace:root, files:[], directories:[], signal };
  if (command) {
    if (args.action && args.action !== 'start' && args.action !== 'run') return;
    const targets = findOutsideWorkspaceWrites(command,{cwd:root,workspaceRoot:root,includeTemp:true}).outside;
    if (typeof args.write_directory === 'string' && args.write_directory.trim()) {
      const requested = path.resolve(root,args.write_directory);
      if (!within(root,requested)) {
        if (!statSync(requested).isDirectory()) throw Error('请指定已存在的目录。');
        targets.push(requested);
      }
    }
    for (const target of targets) {
      const dir = existsSync(target) && statSync(target).isDirectory() ? target : path.dirname(target);
      validateTarget(dir,root,true);
      if (!grant.directories.includes(dir)) grant.directories.push(dir);
    }
  } else if (files.has(tc.name)) {
    const values = [args.path || args.filePath || args.file_path];
    if (tc.name==='fs_operation' && ['move','copy'].includes(String(args.operation))) values.push(args.target);
    for (const value of values) {
      if (typeof value!=='string' || !value.trim()) continue;
      const file=path.resolve(root,value);
      if (within(root,file)) continue;
      validateTarget(file,root,existsSync(file) && statSync(file).isDirectory());
      if (!grant.files.includes(file)) grant.files.push(file);
    }
    // A recursive copy checks each entry again. Scope that check to the
    // approved trees, including a destination that does not yet exist.
    if (grant.files.length && tc.name === 'fs_operation' && args.operation === 'copy'
        && typeof values[0] === 'string' && typeof values[1] === 'string') {
      const from = path.resolve(root,values[0]);
      const to = path.resolve(root,values[1]);
      if (statSync(from).isDirectory()) {
        if (within(from,to) || within(to,from)) throw Error('复制目录的源路径和目标路径不能相互包含。');
        grant.copyTrees = [...grant.files];
      }
    }
  }
  const paths = [...grant.files,...grant.directories];
  if (!paths.length) return;
  const mode = command ? 'command' : ['read_file','file_info'].includes(tc.name) || (tc.name==='fs_operation' && args.operation==='list') ? 'read' : 'write';
  return {grant, request:{workspace:root, paths, mode, tool:tc.name, operation:tc.name==='fs_operation' ? args.operation : undefined,
    ...(command ? {command:redactShellCommandForDisplay(command)} : {})}};
}
