import { describe, expect, it } from 'vitest';
import {
  bumpPatch,
  prepareVersionBump,
  shouldBumpVersion,
} from '../../scripts/bump-pack-version.mjs';

describe('bumpPatch', () => {
  it('patch +1', () => {
    expect(bumpPatch('1.0.0')).toBe('1.0.1');
    expect(bumpPatch('1.2.9')).toBe('1.2.10');
  });
});

describe('shouldBumpVersion', () => {
  it('本地默认自增', () => {
    expect(shouldBumpVersion({})).toBe(true);
  });

  it('CI 默认不自增，ICE_BUMP_VERSION 可覆盖', () => {
    expect(shouldBumpVersion({ CI: 'true' })).toBe(false);
    expect(shouldBumpVersion({ CI: 'true', ICE_BUMP_VERSION: '1' })).toBe(true);
    expect(shouldBumpVersion({ ICE_BUMP_VERSION: '0' })).toBe(false);
  });
});

describe('prepareVersionBump', () => {
  it('同步根版本，依赖与项目同版本且字段在前时也不会被改写', () => {
    const pkg = '{"version":"1.0.0"}';
    const lock = JSON.stringify({
      version: '1.0.0',
      packages: {
        'node_modules/other': { version: '1.0.0' },
        '': { version: '1.0.0' },
      },
    });
    const next = prepareVersionBump(pkg, lock);
    expect(JSON.parse(next.pkg).version).toBe('1.0.1');
    const result = JSON.parse(next.lock);
    expect(result.version).toBe('1.0.1');
    expect(result.packages[''].version).toBe('1.0.1');
    expect(result.packages['node_modules/other'].version).toBe('1.0.0');
  });

  it('不要求锁文件，保留缩进和换行', () => {
    const source = '{\r\n\t"version": "1.0.0"\r\n}\r\n';
    const next = prepareVersionBump(source, null);
    expect(next.pkg).toBe(source.replace('1.0.0', '1.0.1'));
    expect(next.lock).toBeNull();
  });
});
