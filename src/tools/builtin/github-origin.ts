import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Only accept an explicit user-defined SSH host. Never execute SSH config or guess from the alias. */
function pointsAtGithub(config: string, alias: string) {
  let match = false;
  for (const line of config.split(/\r?\n/)) {
    const [key,...values] = line.trim().toLowerCase().split(/\s+#/)[0].split(/\s*=\s*|\s+/);
    if (key === 'include' || key === 'match') return false;
    if (key === 'host') {
      if (values.some(v=>/[!?*"]/.test(v))) return false;
      match = values.includes(alias.toLowerCase());
    }
    if (match && key === 'hostname') return values.length === 1 && values[0] === 'github.com';
  }
  return false;
}

export async function githubRepository(url: string, configFile = path.join(homedir(),'.ssh','config')) {
  const ssh = /^(?:git@([a-z0-9_.-]+):|ssh:\/\/git@([a-z0-9_.-]+)\/)(.+)$/i.exec(url);
  const ownerRepo = ssh?.[3] ?? /^https:\/\/github\.com\/(.+)$/i.exec(url)?.[1];
  const repo = ownerRepo && /^([a-z0-9_-]+\/[a-z0-9_.-]+?)(?:\.git)?$/i.exec(ownerRepo)?.[1];
  if (!repo || /^\.+$/.test(repo.split('/')[1])) return;
  const alias = ssh?.[1] || ssh?.[2];
  if (!alias || alias.toLowerCase() === 'github.com') return repo;
  try {
    const stat = await fs.stat(configFile);
    if (!stat.isFile() || stat.size > 256 * 1024) return;
    if (pointsAtGithub(await fs.readFile(configFile, 'utf8'), alias)) return repo;
  } catch { /* Missing, inaccessible or unsupported config: keep local review available. */ }
}
