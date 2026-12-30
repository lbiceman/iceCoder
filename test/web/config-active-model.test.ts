import { it, expect, vi } from 'vitest';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, startServer } from '../../src/web/server.js';
import { createConfigRouter } from '../../src/web/routes/config.js';

it('switches only the active model using the latest config and rejects stale selections', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ice-active-model-'));
  const configPath = path.join(dir, 'config.json');
  const onConfigSaved = vi.fn();
  const app = await createServer({routes:[{path:'/api/config',router:createConfigRouter({configPath,onConfigSaved})}]});
  const server = await startServer(app,0);
  try {
    const port = server.address();
    if (!port || typeof port === 'string') throw new Error('no local port');
    const url = 'http://127.0.0.1:' + port.port + '/api/config/active-model';
    const patch = (activeModelName:string) => fetch(url, {method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({providerId:'target', activeModelName, apiKey:'stale', providers:[]})});
    const base = {apiUrl:'https://example.invalid/v1', apiKey:'private', modelName:'one,two'};
    const latest = {...base,id:'target',apiMode:'anthropic_messages', headers:{'X-Custom':'value'},custom:true};
    const config = {enableSubAgents:false,providers:[{...base,id:'prior',isDefault:true}, latest]};
    await writeFile(configPath,JSON.stringify(config));
    const result = await patch('two');
    expect(result.status).toBe(200);
    expect(await result.text()).not.toMatch(/private|X-Custom/);
    const saved = await readFile(configPath,'utf8');
    expect(JSON.parse(saved)).toEqual({enableSubAgents:false,providers:[
      {...config.providers[0],isDefault:false}, {...latest, isDefault:true,activeModelName:'two'}]});
    expect((await patch('removed')).status).toBe(409);
    expect(await readFile(configPath,'utf8')).toBe(saved);
    expect(onConfigSaved).toHaveBeenCalledTimes(1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir,{recursive:true,force:true});
  }
});
