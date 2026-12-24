/**
 * 批量编辑工具。
 * 一次调用对文件执行多处查找替换，减少工具调用轮次。
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { RegisteredTool } from '../types.js';
import { fileSandboxError } from '../sandbox/policy.js';
import { getEditHistory } from './undo-edit-tool.js';
import { applyNonRegexReplace } from '../file-edit-fuzzy.js';
import { buildFileChangeDiff, formatToolOutputWithDiff } from '../file-change-diff.js';
import { checkReadBeforeEdit } from '../read-before-edit.js';
import {
  afterSuccessfulMemoryMarkdownWrite,
  assertAgentMemoryWriteAllowed,
  formatMemoryWritePathNote,
  removeStaleMemoryFileIfMoved,
  resolveMemoryRootForPath,
  resolveMemoryWritePath,
  resolveExistingMemoryToolPath,
  sanitizeMemoryContentBeforeWrite,
} from '../../memory/file-memory/memory-write-pipeline.js';

function safePath(filePath: string, baseDir: string): string {
  return path.resolve(baseDir, filePath);
}

/**
 * 创建批量编辑工具。
 */
export function createBatchEditTool(workDir: string, sessionId = 'default'): RegisteredTool {
  return {
    definition: {
      name: 'batch_edit_file',
      // 多处查找替换。比多次 edit_file 更高效。单处修改用 edit_file。
      description:
        'Multiple find-and-replace on a single file. More efficient than multiple edit_file calls. Each replacement executes in order; non-regex search supports fuzzy whitespace/line trim like edit_file. For single changes use edit_file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path relative to the working directory' },
          edits: {
            type: 'array',
            description: 'Ordered list of replacement operations',
            items: {
              type: 'object',
              properties: {
                search: { type: 'string', description: 'Content to find' },
                replace: { type: 'string', description: 'Replacement content' },
                isRegex: { type: 'boolean', description: 'Treat search as a regular expression', default: false },
                replaceAll: { type: 'boolean', description: 'Replace all matches', default: true },
              },
              required: ['search', 'replace'],
            },
          },
          dryRun: {
            type: 'boolean',
            description: 'Preview changes without writing the file',
            default: false,
          },
        },
        required: ['path', 'edits'],
      },
    },
    handler: async (args) => {
      const rawPath = args.path as string;
      const earlyPath = await resolveExistingMemoryToolPath(rawPath, workDir);
      const error = fileSandboxError(workDir,rawPath,earlyPath);
      if (error) return {success:false,output:'',error};
      if (resolveMemoryRootForPath(earlyPath)) {
        const earlyGuard = await assertAgentMemoryWriteAllowed(earlyPath, { sessionId });
        if (earlyGuard) return { success: false, output: '', error: earlyGuard };
      }
      const readErr = checkReadBeforeEdit(workDir, rawPath, sessionId);
      if (readErr) return { success: false, output: '', error: readErr };
      let sourcePath = earlyPath;
      try {
        await fs.access(sourcePath);
      } catch {
        sourcePath = safePath(rawPath, workDir);
      }
      const edits = args.edits as Array<{
        search: string;
        replace: string;
        isRegex?: boolean;
        replaceAll?: boolean;
      }>;
      const dryRun = args.dryRun || false;

      if (!edits || edits.length === 0) {
        return { success: false, output: '', error: '编辑列表不能为空' };
      }

      try {
        let content = await fs.readFile(sourcePath, 'utf-8');
        const originalContent = content;

        // 保存快照（在实际修改前）
        await getEditHistory().saveSnapshot(sourcePath, 'batch_edit_file');
        const results: string[] = [];

        for (let i = 0; i < edits.length; i++) {
          const edit = edits[i];
          const before = content;
          let fuzzy = false;

          if (edit.isRegex) {
            const flags = edit.replaceAll !== false ? 'g' : '';
            content = content.replace(new RegExp(edit.search, flags), edit.replace);
          } else {
            const result = applyNonRegexReplace(
              content,
              edit.search,
              edit.replace,
              edit.replaceAll !== false,
            );
            content = result.content;
            fuzzy = result.fuzzy;
          }

          const changed = before !== content;
          const fuzzyTag = fuzzy ? ', fuzzy match' : '';
          results.push(`  ${i + 1}. "${edit.search}" → "${edit.replace}": ${changed ? `✅ 已替换${fuzzyTag}` : '⚠️ 未匹配'}`);
        }

        const totalChanged = originalContent !== content;
        const destPath = resolveMemoryWritePath(rawPath, workDir, content);
        const denied = fileSandboxError(workDir,destPath);
        if (denied) return {success:false,output:'',error:denied};
        if (resolveMemoryRootForPath(destPath)) {
          const destGuard = await assertAgentMemoryWriteAllowed(destPath, { content, sessionId });
          if (destGuard) return { success: false, output: '', error: destGuard };
        }

        if (!dryRun && totalChanged) {
          let writeContent = content;
          if (resolveMemoryRootForPath(destPath)) {
            writeContent = sanitizeMemoryContentBeforeWrite(content).content;
          }
          await fs.mkdir(path.dirname(destPath), { recursive: true });
          await fs.writeFile(destPath, writeContent, 'utf-8');
          await removeStaleMemoryFileIfMoved(sourcePath, destPath);
          if (resolveMemoryRootForPath(destPath)) {
            await afterSuccessfulMemoryMarkdownWrite(destPath, writeContent, sessionId);
          }
        }

        const header = dryRun
          ? `[预览模式] ${args.path} (${edits.length} 处编辑)`
          : `${args.path} (${edits.length} 处编辑${totalChanged ? ', 已保存' : ', 无变更'})`;
        const storedNote = !dryRun && totalChanged ? formatMemoryWritePathNote(destPath) : '';

        const diff = totalChanged ? buildFileChangeDiff(originalContent, content, args.path as string) : null;

        return {
          success: true,
          output: formatToolOutputWithDiff(`${header}${storedNote}\n${results.join('\n')}`, diff),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, output: '', error: `批量编辑失败: ${message}` };
      }
    },
  };
}
