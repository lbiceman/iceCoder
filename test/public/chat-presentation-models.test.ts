import { describe, expect, it } from 'vitest';
import { matchCheckpoint } from '../../src/public/js/models/checkpoint-match.ts';
import { reuseComposerContent } from '../../src/public/js/models/composer-content.ts';
import { formatStepDuration, formatToolDuration } from '../../src/public/js/models/plan-format.ts';
import {
  countFinished, hasRunningStep, hasSafePlanShape, isPlanComplete, pickActiveStep,
} from '../../src/public/js/models/plan-progress.ts';
import {
  extractToolTarget, formatToolArgsPreview, groupedRoundTools, inferToolIntent, isWriteTool, roundToolTitle,
} from '../../src/public/js/models/tool-activity.ts';

describe('聊天页数据模型', () => {
  it('历史复用不覆盖上传中的附件，技能、路径、文件、图片按各自规则去重', () => {
    const upload = { localId: 'pending', status: 'uploading' };
    const current = {
      text: 'first\nlast', skills: ['Code'], fileRefs: ['D:\\src'], uploadedFiles: [upload],
    };
    const draft = reuseComposerContent({
      text: 'last', skills: ['#CODE', '#constructor'], fileRefs: ['d:/SRC', 'second'],
      uploadedFiles: [{ fileId: 'id' }, { fileId: 'id' }], images: ['url', 'url'],
    }, current);
    expect(draft.text).toBe(current.text);
    expect(draft.skills).toEqual(['Code', 'constructor']);
    expect(draft.fileRefs).toEqual(['D:\\src', 'second']);
    expect(draft.uploadedFiles[0]).toBe(upload);
    expect(draft.uploadedFiles).toHaveLength(2);
    expect(current.uploadedFiles).toHaveLength(1);
    expect(draft.pendingImages).toEqual([{ dataUrl: 'url', file: null }]);
  });

  it('用户消息 ID 更新后，旧 ID 的精确命中优先于排列位置和文本', () => {
    const users = [{ id: 'new', _prevId: 'old', content: 'same' }, { id: 'other' }];
    const entries = [{ preview: 'same' }, { messageId: 'old' }];
    expect(matchCheckpoint('new', undefined, users, entries)).toBe(entries[1]);
  });

  it('文本重复时比较消息时间，无文本且超过八秒则不匹配', () => {
    const entries = [
      { preview: 'a…', userMessageTime: 1000 }, { preview: 'a…', userMessageTime: 5000 },
    ];
    expect(matchCheckpoint('id', 4800, [{ id: 'id', content: 'abc' }], entries)).toBe(entries[1]);
    expect(matchCheckpoint('id', 13001, [], entries)).toBeNull();
  });

  it('进度已满时仍跟踪正在收尾的步骤，失败和跳过都算终态', () => {
    const steps = [{ status: 'skipped' }, { status: 'failed' }, { status: 'running', startedAt: 0 }];
    const plan = { progress: 100, steps };
    expect(hasSafePlanShape({ steps: [null] })).toBe(false);
    expect(countFinished(steps)).toBe(2);
    expect(isPlanComplete(plan)).toBe(true);
    expect(hasRunningStep(plan)).toBe(true);
    expect(pickActiveStep(plan)).toBe(steps[2]);
    expect(formatStepDuration({ startedAt: 5, endedAt: 1 })).toBe('0.0s');
    expect(formatToolDuration({ callTs: 5, resultTs: 60005 })).toBe('01:00');
  });

  it('工具标题优先呈现写入，重复目标合并计数并保留所有跳转 ID', () => {
    const read = { toolName: 'read_file', target: 'a.ts', toolCallId: '1' };
    const edit = { toolName: 'edit_file', target: 'a.ts', toolCallId: '2' };
    expect(roundToolTitle([read, edit])).toEqual(inferToolIntent(edit));
    expect(groupedRoundTools([read, edit])).toEqual([{ tool: edit, count: 2, ids: ['1', '2'] }]);
    expect(isWriteTool('constructor')).toBe(false);
    const args = { pattern: 'fn', path: 'src' };
    expect(formatToolArgsPreview('grep', args, () => 'fallback')).toBe(extractToolTarget('grep', args));
  });
});
