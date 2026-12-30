import { t } from '../i18n.ts';

export function pad2(n: number) {
  return n < 10 ? `0${n}` : `${n}`;
}

export function formatClock(ms: number) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${pad2(m)}:${pad2(s)}`;
}

/** 检查点耗时：带单位，避免 09:09 被看成钟点。 */
export function formatElapsedHuman(ms: number) {
  if (!isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return t('time.hms', { h, m, s });
  if (m > 0) {
    if (s === 0) return t('time.m', { m });
    return t('time.ms', { m, s });
  }
  return t('time.s', { s });
}

export function formatStepDuration(step: { startedAt?: number; endedAt?: number }) {
  if (!step || typeof step.startedAt !== 'number') return '';
  const end = typeof step.endedAt === 'number' ? step.endedAt : Date.now();
  let ms = end - step.startedAt;
  if (ms < 0) ms = 0;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return formatClock(ms);
}

export function formatThousands(n: number) {
  try {
    return Number(n).toLocaleString('en-US');
  } catch (_e) {
    return `${n}`;
  }
}

/** 底栏上下文：小于 1K 原样，1K–1M 用 K，更大用 M。 */
export function formatCompactCount(n: number) {
  const num = Number(n);
  if (!isFinite(num) || num < 0) return '0';
  if (num < 1000) return String(Math.round(num));
  function oneDecimal(x: number) {
    return String(Math.round(x * 10) / 10);
  }
  if (num < 1000000) {
    return (num < 10000 ? oneDecimal(num / 1000) : String(Math.round(num / 1000))) + 'K';
  }
  return `${oneDecimal(num / 1000000)}M`;
}

export function formatToolDuration(record: { callTs?: number; resultTs?: number }) {
  return formatStepDuration({ startedAt: record?.callTs, endedAt: record?.resultTs });
}
