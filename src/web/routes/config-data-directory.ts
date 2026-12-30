import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Router } from 'express';
import { getRuntimeDataDir, USER_DATA_DIR, usesUserDataRoot } from '../../cli/paths.js';
import { checkWrite } from '../../cli/ensure-dir-writable.js';
import { InvalidRepairPath, repairDataPermissions } from '../../cli/data-permissions.js';
import { readPersistedDataDirectory, writePersistedDataDirectory } from '../../runtime/shell-identity.js';
import { isDirectLoopback, isLocalWorkbenchRequest } from '../workspace-access.js';

export function registerDataDirectoryRoutes(router: Router) {
  let repairing = false;
  let pendingDir: string | undefined;
  const canRepair = process.platform === 'win32';
  router.get('/data-directory', (req, res) => {
    res.json({
      dataDir: getRuntimeDataDir(),
      pendingDir,
      defaultDataDir: USER_DATA_DIR,
      persistedDataDir: readPersistedDataDirectory(),
      canPersist: usesUserDataRoot() && isDirectLoopback(req),
      canRepair: canRepair && isDirectLoopback(req),
    });
  });

  // Deliberately under /api/config so first-run setup works without an LLM.
  router.post('/data-directory/repair', async (req, res) => {
    if (!canRepair || !isLocalWorkbenchRequest(req) || !req.is('application/json') ||
        req.get('X-Ice-Repair') !== '1') {
      res.status(403).json({ code: 'localOnly' });
      return;
    }
    if (repairing) {
      res.status(409).json({ code: 'repairBusy' });
      return;
    }
    const input = req.body?.dataDir;
    if (typeof input !== 'string' || !input.trim() || input.length > 4096) {
      res.status(400).json({ code: 'repairInvalid' });
      return;
    }
    repairing = true;
    try {
      const report = await repairDataPermissions(input.trim(), [
        getRuntimeDataDir(), readPersistedDataDirectory(), USER_DATA_DIR,
      ]);
      res.json(report);
    } catch (error) {
      const code = error instanceof InvalidRepairPath ? 'repairInvalid'
        : (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'repairMissing' : 'repairDenied';
      res.status(400).json({ code });
    } finally { repairing = false; }
  });

  router.put('/data-directory', async (req, res) => {
    if (!isDirectLoopback(req) || !req.is('application/json') || (req.headers.origin && !isLocalWorkbenchRequest(req))) {
      res.status(403).json({ code: 'localOnly' });
      return;
    }
    if (!usesUserDataRoot()) {
      res.status(400).json({ error: '开发模式不能改生产数据目录指针' });
      return;
    }
    const input = req.body?.dataDir;
    if (input !== null && (typeof input !== 'string' || !path.isAbsolute(input.trim()))) {
      res.status(400).json({ error: 'dataDir 必须是绝对路径或 null' });
      return;
    }
    const selected = input === null ? null : path.resolve(input.trim());
    try {
      if (selected) {
        // Verify a new location before changing the pointer. Do not migrate
        // data or adjust ACLs just because a folder was selected.
        await fs.mkdir(selected, { recursive: true, mode: 0o700 });
        await checkWrite(selected);
      }
      writePersistedDataDirectory(selected);
      pendingDir = selected ?? USER_DATA_DIR;
      res.json({
        success: true, dataDir: selected ?? USER_DATA_DIR,
        defaultDataDir: USER_DATA_DIR, persistedDataDir: readPersistedDataDirectory(),
        canPersist: true, canRepair, restartRequired: true,
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : '保存位置失败' });
    }
  });
}
