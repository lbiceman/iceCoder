import { describe, expect, it } from 'vitest';
import { ChatOutbox } from '../../src/public/js/chat-outbox';
import { DeliveryReceipts } from '../../src/web/chat-delivery.js';
import { ChatReceiptStore } from '../../src/web/chat-receipt-store.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

describe('会话消息交付', () => {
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
