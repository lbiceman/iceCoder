import { expect, it } from 'vitest';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import express from 'express';
import {createConfigRouter} from '../../src/web/routes/config.js';

it('persists the single switch, ignores legacy expressions and preserves the setting when models change',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'ice-config-api-'));
  const configPath=path.join(dir,'config.json');
  const app=express();
  app.use(express.json());
  app.use('/api/config',createConfigRouter({configPath}));
  const server=createServer(app);
  try {
    await writeFile(configPath,JSON.stringify({providers:[],shellBlacklist:['.*'],skipPermissionChecks:true}));
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const url='http://127.0.0.1:'+(server.address() as {port:number}).port+'/api/config';
    const get=async()=>(await fetch(url)).json();
    const send=(route:string,method:string,body:object)=>fetch(url+route,{
      method,headers:{'content-type':'application/json'},body:JSON.stringify(body),
    });
    const initial=await get();
    expect(initial.sandboxEnabled).toBe(false);
    expect(initial).not.toHaveProperty('shellBlacklist');
    expect((await send('/sandbox','PATCH',{sandboxEnabled:'false'})).status).toBe(400);
    expect((await send('/shell-blacklist','PATCH',{shellBlacklist:[]})).status).toBe(404);
    expect((await send('/sandbox','PATCH',{sandboxEnabled:true})).status).toBe(200);
    const saved=await send('','POST',{providers:[{id:'local',apiUrl:'https://example.com',apiKey:'dummy-value',
      modelName:'example',parameters:{temperature:0},isDefault:true}]});
    expect(saved.status).toBe(200);
    expect(await get()).toMatchObject({sandboxEnabled:true,skipPermissionChecks:true});
    expect(JSON.parse(await readFile(configPath,'utf8'))).not.toHaveProperty('shellBlacklist');
    expect((await send('/sandbox','PATCH',{sandboxEnabled:false})).status).toBe(200);
    expect((await get()).sandboxEnabled).toBe(false);
    const responses = await Promise.all([
      send('/sandbox','PATCH',{sandboxEnabled:true}),
      send('','POST',{providers:[]}),
      send('/skip-permission-checks','PATCH',{skipPermissionChecks:false}),
    ]);
    expect(responses.map(res=>res.status)).toEqual([200,200,200]);
    expect(await get()).toMatchObject({sandboxEnabled:true,skipPermissionChecks:false,providers:[]});
    await writeFile(configPath,'{"sandboxEnabled":');
    expect((await send('','POST',{providers:[]})).status).toBe(500);
    expect(await readFile(configPath,'utf8')).toBe('{"sandboxEnabled":');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await rm(dir,{recursive:true,force:true});
  }
});
