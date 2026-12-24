import { promises as fs } from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-write.js';
import type { DreamConfig } from './memory-config.js';
import { validatePathWithSymlink } from './memory-security.js';

type BackupConfig = Pick<DreamConfig, 'enableBackup' | 'backupDir' | 'maxBackups'>;
type Reason = 'will_be_overwritten' | 'will_be_deleted' | 'index_update';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function validEntry(filename: unknown): filename is string {
  if (typeof filename !== 'string' || !filename.trim() || path.isAbsolute(filename)) return false;
  if (filename.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) return false;
  return filename.toLowerCase() !== 'manifest.json';
}

function backupTargets(plan: Record<string, unknown>) {
  const targets = new Map<string, Reason>();
  if (Array.isArray(plan.file_writes)) {
    for (const write of plan.file_writes) {
      const { filename } = asRecord(write);
      if (validEntry(filename)) targets.set(filename, 'will_be_overwritten');
    }
  }
  if (plan.new_index) targets.set('MEMORY.md', 'index_update');
  if (Array.isArray(plan.file_deletes)) {
    for (const filename of plan.file_deletes) {
      if (validEntry(filename)) targets.set(filename, 'will_be_deleted');
    }
  }
  return targets;
}

/** 模型计划与持久化清单都只接受根目录内的相对路径。 */
async function copyEntry(from: string, to: string, filename: string): Promise<void> {
  const source = await validatePathWithSymlink(filename, from);
  const target = await validatePathWithSymlink(filename, to);
  const content = await fs.readFile(source, 'utf8');
  await fs.mkdir(path.dirname(target), { recursive: true });
  await writeFileAtomic(target, content, 'utf-8');
}

export class DreamBackupStore {
  constructor(private readonly config: BackupConfig) {}

  private async names(): Promise<string[]> {
    const entries = await fs.readdir(this.config.backupDir, { withFileTypes: true }).catch(() => []);
    return entries.filter(e => e.isDirectory() && e.name.startsWith('backup-'))
      .map(e => e.name).sort().reverse();
  }

  async create(memoryDir: string, parsed: unknown): Promise<string | null> {
    if (!this.config.enableBackup) return null;
    const plan = asRecord(parsed);
    const targets = backupTargets(plan);
    if (!targets.size) return null;

    const { backupDir } = this.config;
    await fs.mkdir(backupDir, { recursive: true });
    // 并发写入各自的临时目录，清单完成后整体发布，避免同毫秒创建的备份互相覆盖。
    const staging = await fs.mkdtemp(path.join(backupDir, '.pending-'));
    let published = false;
    try {
      const backedUpFiles: { filename: string; reason: Reason }[] = [];
      for (const [filename, reason] of targets) {
        try {
          await copyEntry(memoryDir, staging, filename);
          backedUpFiles.push({ filename, reason });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.debug('[memory-dream] Unable to back up', filename, error);
          }
        }
      }
      if (!backedUpFiles.length) return null;
      const timestamp = new Date().toISOString();
      const manifest = {
        timestamp, backedUpFiles,
        dreamSummary: typeof plan.summary === 'string' ? plan.summary : '',
        dreamActions: Array.isArray(plan.actions) ? plan.actions : [],
      };
      await writeFileAtomic(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
      const name = 'backup-' + timestamp.replace(/[:.]/g, '-') + '-' + staging.slice(-6);
      const destination = path.join(backupDir, name);
      await fs.rename(staging, destination);
      published = true;
      for (const old of (await this.names()).slice(this.config.maxBackups)) {
        await fs.rm(path.join(backupDir, old), { recursive: true, force: true })
          .catch(error => console.debug('[memory-dream] Unable to prune backup', old, error));
      }
      return destination;
    } finally {
      if (!published) await fs.rm(staging, { recursive: true, force: true });
    }
  }

  private async manifest(name: string) {
    const directory = path.join(this.config.backupDir, name);
    const file = await validatePathWithSymlink('manifest.json', directory);
    const data = asRecord(JSON.parse(await fs.readFile(file, 'utf8')));
    const files = new Set<string>();
    if (Array.isArray(data.backedUpFiles)) {
      for (const entry of data.backedUpFiles) {
        const { filename } = asRecord(entry);
        if (validEntry(filename)) files.add(filename);
      }
    }
    return { directory, files, timestamp: typeof data.timestamp === 'string' ? data.timestamp : '' };
  }

  async restore(memoryDir: string, backupName?: string): Promise<number> {
    const names = await this.names();
    const name = backupName ?? names[0];
    if (!name || !names.includes(name)) return 0;
    const manifest = await this.manifest(name).catch(() => null);
    if (!manifest) return 0;
    await fs.mkdir(memoryDir, { recursive: true });
    let restored = 0;
    for (const filename of manifest.files) {
      try {
        await copyEntry(manifest.directory, memoryDir, filename);
        restored++;
      } catch (error) {
        console.debug('[memory-dream] Unable to restore', filename, error);
      }
    }
    return restored;
  }

  async list() {
    return Promise.all((await this.names()).map(async name => {
      const manifest = await this.manifest(name).catch(() => null);
      return { name, timestamp: manifest?.timestamp ?? '', fileCount: manifest?.files.size ?? 0 };
    }));
  }
}
