import {it,expect} from 'vitest';
import {createToolUsageSection} from '../../src/prompts/sections.js';

it('adapts examples and editing guidance to independent context and output limits',()=>{
  const names = ['read_file','edit_file','write_file','grep'];
  const full = createToolUsageSection(names).content;
  const compact = createToolUsageSection(names,{maxContextTokens:32768}).content;
  const short = createToolUsageSection(names,{maxOutputTokens:4096}).content;
  expect(compact.length).toBeLessThan(full.length);
  expect(compact).not.toContain('write_file example');
  expect(short).toContain('write_file example');
  expect(short).toContain('Keep each edit small');
  expect(full).not.toContain('Keep each edit small');
  expect(createToolUsageSection(['read_file'],{maxOutputTokens:1024}).content)
    .not.toMatch(/Keep each edit small|write_file|run_command/);
});
