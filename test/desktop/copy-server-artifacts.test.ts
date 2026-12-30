import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicJs = path.join(__dirname, '../../src/public/js');

describe('会话冰豆脚本依赖', () => {
  it('像素宠物的绘图、交互和语言依赖可由前端打包', () => {
    const src = readFileSync(path.join(publicJs, 'session-pet.js'), 'utf-8');
    const imports = [...src.matchAll(/from ['"]\.\/([^'"]+\.[jt]s)['"]/g)].map((m) => m[1]);
    expect(imports).toEqual(expect.arrayContaining(['views/ice-bean.js','views/pet-position.js','session-pet-harness-expr.js']));
    for (const file of imports) {
      expect(existsSync(path.join(publicJs, file))).toBe(true);
    }
  });
});
