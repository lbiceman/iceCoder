import { describe, expect, it } from 'vitest';
import { ChatOutbox } from '../../src/public/js/chat-outbox';
import { DeliveryReceipts } from '../../src/web/chat-delivery.js';
import { ChatReceiptStore } from '../../src/web/chat-receipt-store.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('会话消息交付', () => {
  it('reconciles a large message without uploading it twice or losing the in-memory draft', () => {
    const box = new ChatOutbox();
    box.subscribe('room','server');
    const original = {type:'message' as const,content:'caption',images:['x'.repeat(500000)]};
    box.enqueue('room',original);
    const sent = box.nextPacket(true)!;
    expect(sent.type).toBe('message');
    box.retry(sent.deliveryId);
    const check = box.nextPacket(true)!;
    expect(check.type).toBe('delivery_check');
    expect(JSON.stringify(check).length).toBeLessThan(200);
    box.acknowledge({...check,state:'uncertain'});
    expect(box.nextPacket(true)).toBeUndefined();
    expect(box.takeUncertain('room')).toMatchObject(original);
  });

  it('reserves IDs across sessions when escaping text exhausts the persistence limit', () => {
    let saved = '';
    const storage = {getItem:()=>saved,setItem:(_:string,v:string)=>{saved=v;},removeItem:()=>{saved='';}};
    const q = new ChatOutbox(64,storage);
    for (const session of ['a','b','c']) {
      q.subscribe(session,'boot');
      q.enqueue(session,{type:'message',content:session==='a'?'\n'.repeat(90000):'x'.repeat(130900)});
      q.next();
    }
    expect(saved.length).toBeLessThanOrEqual(128*1024);
    const restored = new ChatOutbox(64,storage);
    for (const session of ['a','b','c']) {
      restored.subscribe(session,'boot');
      expect(restored.nextPacket(true)).toMatchObject({sessionId:session,type:'delivery_check'});
    }
  });
  it('重启后只核对编号，查不到回执保留原文且不再自动发出', () => {
    const box = new ChatOutbox();
    box.enqueue('a',{type:'message',content:'保留原文'});
    box.subscribe('a','old');
    const sent = box.next()!;
    box.subscribe('a','new');
    expect(box.nextPacket(true)).toEqual({type:'delivery_check',sessionId:'a',deliveryId:sent.deliveryId,serverId:'old'});
    expect(box.takeUncertain('a')).toBeUndefined();
    expect(box.retry(sent.deliveryId)).toBe(true);
    expect(box.nextPacket(true)).toBeUndefined();
    expect(box.snapshot('a').uncertain).toBe(true);
    expect(box.takeUncertain('a')?.content).toBe('保留原文');
  });

  it('中断或残缺的回执不能当做成功，独立进程不能重复执行相同编号', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(),'ice-receipts-'));
    try {
      const first = new ChatReceiptStore(root, 'first');
      const second = new ChatReceiptStore(root, 'second');
      let calls = 0;
      const execute = async () => { calls++; };
      await expect(first.route('interrupted','digest', async () => { throw Error('crash'); })).rejects.toThrow('crash');
      expect(await second.lookup('interrupted','first')).toBe('uncertain');
      expect(await second.route('interrupted','digest',execute)).not.toBe('accepted');
      expect(calls).toBe(0);
      const result = await Promise.all([first.route('same','digest',execute),second.route('same','digest',execute)]);
      expect(result.filter(x=>x==='accepted')).toHaveLength(1);
      expect(calls).toBe(1);
      const owner = result[0]==='accepted'?'first':'second';
      expect(await second.lookup('same',owner)).toBe('accepted');
      expect(await second.lookup('same',owner,'changed')).toBe('rejected');
      expect(await second.lookup('unknown',owner)).toBe('uncertain');
      const dir=path.join(root,'.delivery-receipts');
      for(const name of await fs.readdir(dir)) await fs.truncate(path.join(dir,name),2);
      expect(await first.lookup('same',owner)).toBe('uncertain');
    } finally {
      await fs.rm(root,{recursive:true,force:true,maxRetries:3});
    }
  });
  it('falls back to IDs on quota pressure and lets the user recheck without resending',()=>{
    let record = '';
    const tab = {getItem:()=>record,setItem:(_key:string,value:string)=>{
      if (value.length>512) throw Error('quota');
      record=value;
    },removeItem:()=>{record='';}};
    const outbox = new ChatOutbox(4,tab);
    outbox.subscribe('a','boot');
    outbox.enqueue('a',{type:'message',content:'private'.repeat(200)});
    const sent = outbox.next()!;
    expect(record).toContain(sent.deliveryId);
    expect(record).not.toContain('private');
    const restored = new ChatOutbox(4,tab);
    restored.subscribe('a','new');
    const probe = restored.nextPacket(true)!;
    expect(probe.type).toBe('delivery_check');
    expect(restored.recheck('a')).toBe(false);
    restored.acknowledge({...probe,state:'uncertain'});
    expect(restored.nextPacket(true)).toBeUndefined();
    expect(restored.recheck('b')).toBe(false);
    expect(restored.recheck('a')).toBe(true);
    expect(restored.nextPacket(false)).toBeUndefined();
    expect(restored.nextPacket(true)).toEqual(probe);
    restored.acknowledge({...probe,state:'accepted'});
    expect(restored.recheck('a')).toBe(false);
    expect(record).toBe('');
  });

  it.each(['accepted','uncertain'] as const)('recovers attachment receipts without retaining or replaying payloads (%s)', state => {
    let record = '';
    const tab = {getItem:()=>record,setItem:(_key:string,value:string)=>{record=value;},removeItem:()=>{record='';}};
    const live = new ChatOutbox(2,tab);
    live.subscribe('room','boot');
    live.enqueue('room',{type:'message',content:'private caption',images:['private bytes'],referencePaths:['private path']});
    const sent = live.next()!;
    expect(record).not.toContain('private');
    const restored = new ChatOutbox(2,tab);
    restored.subscribe('room','newBoot');
    expect(restored.nextPacket(true)).toEqual({type:'delivery_check',sessionId:'room',
      serverId:'boot',deliveryId:sent.deliveryId});
    expect(restored.acknowledge({sessionId:'room',deliveryId:sent.deliveryId,state})).toBe(true);
    expect(restored.nextPacket(true)).toBeUndefined();
    expect(restored.takeUncertain('room')).toBeUndefined();
    if (state === 'uncertain') {
      expect(restored.snapshot('room')).toMatchObject({uncertain:true,receiptOnly:true});
      restored.takeUncertain('room',true);
    }
    expect(record).toBe('');
  });
  it('刷新仅恢复本标签页待核对的纯文字，保留会话边界，确认后清除', () => {
    let record = '';
    const tab = {getItem:()=>record,setItem:(_key:string,value:string)=>{record=value;},removeItem:()=>{record='';}};
    const original = new ChatOutbox(4,tab);
    original.subscribe('A','boot');
    original.enqueue('A',{type:'message',content:'第一条'});
    original.enqueue('B',{type:'message',content:'第二条'});
    original.enqueue('A',{type:'message',content:'图像',images:['secret']});
    original.acknowledge({...original.next()!,state:'accepted'});
    expect(record).not.toMatch(/第一条|图像|secret/);
    const restored = new ChatOutbox(4,tab);
    restored.subscribe('B','boot');
    expect(restored.next()).toBeUndefined();
    expect(restored.takeUncertain('A')).toBeUndefined();
    expect(restored.takeUncertain('B')).toEqual({type:'message',content:'第二条'});
    expect(record).toBe('');
    record = '[{"session":"B","content":"old","createdAt":1}]';
    expect(new ChatOutbox(4,tab).count('B')).toBe(0);
    record = 'corrupt';
    expect(new ChatOutbox(4,tab).count('B')).toBe(0);
    expect(record).toBe('');
    const blocked = ()=>{throw Error('unavailable');};
    const memory = new ChatOutbox(1,{getItem:blocked,setItem:blocked,removeItem:blocked});
    expect(memory.enqueue('A',{type:'message',content:'ok'})).toBe(true);
  });
  it('握手前不发送，重连重发使用同一编号，原会话确认后才能继续', () => {
    const q = new ChatOutbox();
    for (let i = 0; i < 21; i++) expect(q.enqueue('A', {type:'message',content:String(i)})).toBe(true);
    expect(q.next()).toBeUndefined();
    q.subscribe('B','boot');
    expect(q.next()).toBeUndefined();
    q.subscribe('A','boot');
    const first = q.next()!;
    expect(first.content).toBe('0');
    expect(q.next()).toBeUndefined();
    q.disconnect();
    q.subscribe('A','boot');
    expect(q.next()).toEqual(first);
    expect(q.acknowledge({...first, sessionId:'B', state:'accepted'})).toBe(false);
    expect(q.count('A')).toBe(21);
    expect(q.acknowledge({...first, state:'accepted'})).toBe(true);
    expect(q.next()?.content).toBe('1');
  });

  it('队列满时拒绝新输入，服务重启后不重放结果未知的请求', () => {
    const q = new ChatOutbox(2);
    for (const text of ['a','b','c']) expect(q.enqueue('A',{type:'message',content:text})).toBe(text!=='c');
    q.subscribe('A','one');
    expect(q.next()?.content).toBe('a');
    q.subscribe('A','two');
    expect(q.next()).toBeUndefined();
    expect(q.snapshot('A').uncertain).toBe(true);
    expect(q.takeUncertain('A')?.content).toBe('a');
    expect(q.next()?.content).toBe('b');
  });

  it('并发重发与确认丢失只处理一次，其他会话独立，拒绝复用编号更改正文', async () => {
    const log = new DeliveryReceipts();
    let calls = 0;
    const work = async () => { calls++; };
    const send = (sid:string, body='body') => log.accept(sid,'token',body,work);
    expect(await Promise.all([send('A'),send('A')])).toEqual(['accepted','accepted']);
    expect(await send('A')).toBe('accepted');
    expect(await send('A','changed')).toBe('rejected');
    expect(await send('B')).toBe('accepted');
    expect(calls).toBe(2);
  });
});

it('binds durable receipts to the original delivery key and commit line',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ice-delivery-binding-'));
  try {
    const store=new ChatReceiptStore(root,'server');
    const send=async()=>{};
    const dir=path.join(root,'.delivery-receipts');
    await store.route('a','payload',send);
    const [first]=await fs.readdir(dir);
    const a=await fs.readFile(path.join(dir,first),'utf8');
    await store.route('b','payload',send);
    const second=(await fs.readdir(dir)).find(entry=>entry!==first)!;
    await fs.writeFile(path.join(dir,second),a);
    expect(await store.lookup('b','server')).toBe('uncertain');
    const lines=a.split('\n');
    lines[1]=String(Number(lines[1])-1000);
    await fs.writeFile(path.join(dir,first),lines.join('\n'));
    expect(await store.lookup('a','server')).toBe('uncertain');
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

it('rechecks a competing in-flight receipt in the same boot without rerouting',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'ice-delivery-live-'));
  const {deliveryServerId}=await import('../../src/web/chat-delivery.js');
  const a=new DeliveryReceipts(root),b=new DeliveryReceipts(root);
  let start!:()=>void, finish!:()=>void;
  const running=new Promise<void>(r=>{start=r});
  const wait=new Promise<void>(r=>{finish=r});
  let calls=0;
  const first=a.accept('s','id','data', async()=>{calls++;start();await wait;});
  try {
    await running;
    const repeat=()=>b.accept('s','id','data',async()=>{calls++});
    expect(await repeat()).toBe('uncertain');
    finish();
    expect(await first).toBe('accepted');
    expect(await b.lookup('s','id',deliveryServerId)).toBe('accepted');
    expect(await repeat()).toBe('accepted');
    expect(calls).toBe(1);
  } finally {finish();await first;await fs.rm(root,{recursive:true,force:true});}
});
