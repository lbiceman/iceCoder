/**
 * 冰豆（Ice Bean）色板与 token 下标工具（浏览器与 Vitest 共用，ESM）
 * 脚下进度条使用 token 百分比，眼睛高光默认使用 SESSION_PET_EYE_COLOR。
 */
import { t } from './i18n.ts';

/** 会话指示器在用户界面中的显示名称（无障碍与文案统一入口） */
export const SESSION_PET_DISPLAY_NAME = t('pet.name');

export const SESSION_PET_PALETTE_COLORS = [
  '#88EDC7',
  '#86E0FF',
  '#F1A8B2',
];

/** 冰豆默认眼睛色 */
export const SESSION_PET_EYE_COLOR = '#86E0FF';

const DEFAULT_FALLBACK = '#FCD7E4';

/**
 * @param {number} pct 0…100
 * @param {number} colorCount
 * @returns {number} 0…colorCount-1
 */
export function tokenPercentToPaletteIndex(pct, colorCount) {
  const n = colorCount;
  if (n <= 0) return 0;
  if (n === 1) return 0;
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  return Math.min(n - 1, Math.floor((p / 100) * n));
}

/**
 * @param {number} pct
 * @param {string[]} [colors]
 * @returns {string}
 */
export function eyeColorForTokenPct(pct, colors) {
  if (Array.isArray(colors) && colors.length === 0) return DEFAULT_FALLBACK;
  const arr = colors && colors.length > 0 ? colors : SESSION_PET_PALETTE_COLORS;
  if (!arr.length) return DEFAULT_FALLBACK;
  if (arr.length === 1) return arr[0];
  const idx = tokenPercentToPaletteIndex(pct, arr.length);
  return arr[idx];
}

/**
 * @param {string[]} [colors]
 * @returns {string}
 */
export function pickRandomPaletteColor(colors) {
  const arr = colors && colors.length > 0 ? colors : SESSION_PET_PALETTE_COLORS;
  if (!arr.length) return DEFAULT_FALLBACK;
  const i = Math.floor(Math.random() * arr.length);
  return arr[i];
}

/**
 * @param {object} o
 * @param {number} o.tokenPct
 * @param {number} o.tokenUsed
 * @param {number} o.tokenMax
 * @param {number} o.tokenOutput
 * @param {string} o.tokenUsedLabel
 * @param {string} o.tokenMaxLabel
 * @param {string} o.outputLabel
 */
export function buildSessionPetCanvasAriaLabel(o) {
  const meter = t('pet.meter');
  let usage = t('pet.usage', { pct: o.tokenPct });
  if (o.tokenMax) usage += t('pet.usageDetail', { used: o.tokenUsedLabel, max: o.tokenMaxLabel });
  usage += t('pet.output', { output: o.outputLabel });
  return t('pet.name') + ' · ' + meter + ' ' + usage;
}
