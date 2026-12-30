import { expect, it } from 'vitest';
import { getModelMaxContext } from '../../src/config/model-capabilities.js';

it('recognizes the current Flash alias without widening older DeepSeek windows', () => {
  expect(getModelMaxContext('deepseek-flash')).toBe(1_000_000);
  expect(getModelMaxContext('DEEPSEEK-V4-FLASH')).toBe(1_000_000);
  expect(getModelMaxContext('deepseek-chat')).toBe(131072);
});
