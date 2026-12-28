import { scanInputs, type ScanMetrics } from '../src/harness/verified-inputs.js';

// Read-only benchmark. Never print input contents, paths to user files or hashes.
const runs: ScanMetrics[] = [];
for (let i = 0; i < 2; i++) {
  const result = await scanInputs(process.cwd(), undefined, metrics => runs.push(metrics));
  const { directories, ...metrics } = runs[i];
  const heaviest = Object.entries(directories)
    .sort((a,b) => b[1].bytesRead - a[1].bytesRead || b[1].files - a[1].files)
    .slice(0, 8);
  console.log(JSON.stringify({ pass: i ? 'warm' : 'cold', ...metrics, heaviest }, null, 2));
  if (!result.digest) { process.exitCode = 1; break; }
}
