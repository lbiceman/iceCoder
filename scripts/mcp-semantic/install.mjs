/** Opt-in component, deliberately outside the application's dependency tree. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join, basename, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pipeline } from 'node:stream/promises';

const revision = '761b726dd34fb83930e26aab4e9ac3899aa1fa78';
const files = {
  'onnx/model_int8.onnx': '4d24e2bc01a447951524466ef533e52944bf48509e6552810bcee1a2711cb02c',
  'tokenizer.json': '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39',
  'tokenizer_config.json': 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b',
};
const parent = resolve(process.argv.find(arg => arg.startsWith('--output='))?.slice(9) || join(homedir(),'.iceCoder','models'));
const target = join(parent,'mcp-e5-v1');
const local = process.argv.find(arg => arg.startsWith('--from='))?.slice(7);
const npm = process.env.npm_execpath ?? join(dirname(process.execPath),'node_modules','npm','bin','npm-cli.js');
if (await access(join(target,'installed.json')).then(() => true, () => false)) {
  console.log('Already installed',target);
  process.exit(0);
}

await mkdir(parent,{recursive:true});
const stage = await mkdtemp(join(parent,'.mcp-e5-'));
try {
  for (const [name,expected] of Object.entries(files)) {
    const location = join(stage,basename(name));
    console.log('Installing',name);
    if (local) await copyFile(join(local,basename(name)),location);
    else {
      const url = 'https://huggingface.co/Xenova/multilingual-e5-small/resolve/' + revision + '/' + name;
      const response = await fetch(url,{signal:AbortSignal.timeout(600_000)});
      if (!response.ok || !response.body) throw Error('Model download failed ('+response.status+')');
      await pipeline(response.body,createWriteStream(location,{flags:'wx'}));
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(location)) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw Error('Checksum mismatch for ' + name);
  }
  for (const file of ['package.json','package-lock.json']) await copyFile(new URL(file,import.meta.url),join(stage,file));
  const result = spawnSync(process.execPath,[npm,'ci','--ignore-scripts','--no-audit','--no-fund'],{
    cwd:stage,windowsHide:true,stdio:'inherit',
  });
  if (result.status !== 0) throw result.error ?? Error('Could not install the local CPU runtime');
  const binding = join(stage,'node_modules','onnxruntime-node','bin','napi-v6',process.platform,process.arch);
  await access(join(binding,'onnxruntime_binding.node'));
  await writeFile(join(stage,'installed.json'),JSON.stringify({revision,files}));
  await rename(stage,target);
  console.log('Installed',target,'— restart iceCoder to use local search.');
} catch (error) {
  await rm(stage,{recursive:true,force:true});
  throw error;
}
