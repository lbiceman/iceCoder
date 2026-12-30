#!/usr/bin/env node
/**
 * npm pack 前把 package.json 的 patch 版本 +1。
 * 这样 `npm install -g ./ice-coder-<version>.tgz` 会像 Claude Code / OpenCode 一样
 * 看到新版本并覆盖全局旧包（不必先 uninstall）。
 *
 * CI 默认不自增（避免评测/流水线把仓库版本改脏）。本地可用 ICE_BUMP_VERSION=0 关闭。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeTextFileIfChanged } from './write-text-file-if-changed.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function bumpPatch(version) {
  const match = String(version).trim().match(/^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
  if (!match) {
    throw new Error(`无法自增版本号: ${version}`);
  }
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

export function shouldBumpVersion(env = process.env) {
  const flag = env.ICE_BUMP_VERSION?.trim().toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'no') return false;
  if (flag === '1' || flag === 'true' || flag === 'yes') return true;
  const ci = env.CI?.trim().toLowerCase();
  if (ci && ci !== '0' && ci !== 'false') return false;
  return true;
}

function formatJson(data, source) {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const indent = source.match(/\n([ \t]+)"/)?.[1] ?? 2;
  return JSON.stringify(data, null, indent).replaceAll('\n', eol) + (source.endsWith('\n') ? eol : '');
}

// Only update package roots. Dependencies can share the project's version.
export function prepareVersionBump(pkgText, lockText) {
  const pkg = JSON.parse(pkgText);
  const oldVersion = pkg.version;
  const newVersion = bumpPatch(oldVersion);
  pkg.version = newVersion;
  const lock = lockText == null ? null : JSON.parse(lockText);
  if (lock) {
    lock.version = newVersion;
    if (lock.packages?.['']) lock.packages[''].version = newVersion;
  }
  return {
    oldVersion,
    newVersion,
    pkg: formatJson(pkg, pkgText),
    lock: lock ? formatJson(lock, lockText) : null,
  };
}

function main() {
  if (!shouldBumpVersion()) {
    console.log('[bump-pack-version] skip（CI 或 ICE_BUMP_VERSION=0）');
    return;
  }

  const pkgPath = path.join(root, 'package.json');
  const pkgText = fs.readFileSync(pkgPath, 'utf8');
  const lockPath = path.join(root, 'package-lock.json');
  const lockText = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, 'utf8') : null;
  const { oldVersion, newVersion, pkg, lock } = prepareVersionBump(pkgText, lockText);
  writeTextFileIfChanged(pkgPath, pkg);
  try {
    if (lock) writeTextFileIfChanged(lockPath, lock);
  } catch (error) {
    writeTextFileIfChanged(pkgPath, pkgText);
    throw error;
  }

  console.log(`[bump-pack-version] ${oldVersion} -> ${newVersion}`);
}

const invokedAsCli = process.argv[1]
  ? path.basename(process.argv[1]).replace(/\\/g, '/') === 'bump-pack-version.mjs'
  : false;
if (invokedAsCli) {
  main();
}
