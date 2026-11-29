import test from 'node:test';
import assert from 'node:assert/strict';
import { createPanelFileService } from '../workbench/panel-file-service.js';

const sender = { id: 'test', frameId: 0, tab: { id: 5 }, url: 'https://allowed.example/post' }; // 浏览器提供的真实顶层来源。
const browser = { runtime: { id: 'test' }, storage: { local: { get: async () => ({ settings: { panelDomains: ['allowed.example'] } }) } } };
const line = '2026-11-15 12:00:00 | 本页 | https://pan.baidu.com/s/1r | 提取码:- | 密码:- | 页面:' + sender.url + '\n';
const request = { type: 'panelFiles.append', id: 'abcdef12-3456-7890-abcd-ef1234567890', kind: 'mapping', lines: [line] };

// 用字节文件模拟文件系统报错：故意在实际落盘后丢失 close 回报。
function diskFile() {
  let content = '既有记录', lost = true;
  return {
    name: '同名.txt', queryPermission: async () => 'granted', isSameEntry: async function (other) { return this === other; },
    getFile: async () => new Blob([content]),
    async createWritable() {
      let addition = '';
      return { async seek(offset) { assert.equal(offset, new Blob([content]).size); }, async write(text) { addition = text; }, async abort() {},
        async close() { content += addition; if (lost) { lost = false; throw Error('回报中断'); } } };
    },
    read: () => content,
  };
}

test('已落盘但回报丢失：重启后只核对原文件，换成另一同名文件时绝不重放', async () => {
  let selected = diskFile();
  const original = selected, state = new Map(); // 临时存储跨服务实例继续可用。
  const store = { getHandle: async () => selected, getPanelWrite: async k => state.get(JSON.stringify(k)), setPanelWrite: async (k,v) => state.set(JSON.stringify(k),v),
    clearPanelWrite: async k => state.delete(JSON.stringify(k)) }; // IndexedDB 的数组键按值比较。
  const service = () => createPanelFileService({ browser, store });
  await assert.rejects(service()(request, sender), /回报中断/);
  const once = '既有记录\n' + line;
  assert.equal(original.read(), once);
  selected = diskFile();
  await assert.rejects(service()(request, sender), /原文件/);
  assert.equal(selected.read(), '既有记录');
  selected = original;
  assert.equal((await service()(request, sender)).ok, true);
  assert.equal(original.read(), once);
  await assert.rejects(service()({ ...request, lines: [line.replace('本页', '其他')] }, sender));
  assert.equal(original.read(), once);
  await service()({ ...request, type: 'panelFiles.received' }, sender);
  assert.equal(state.size, 0, '收到成功回执后不长期保留文件记录的副本');
});

test('不受信任来源不能访问或写入配置文件；未授权不自动请求，未选择才允许回退', async () => {
  let handle = { name: '私有名称.txt', queryPermission: async () => 'prompt', requestPermission: () => assert.fail('后台不应申请权限') };
  const store = { getHandle: async () => handle, getPanelWrite: async () => null, setPanelWrite: () => assert.fail('不应开始写入') };
  const route = createPanelFileService({ browser, store });
  for (const invalid of [{...sender,id:'other'}, {...sender,frameId:2}, {...sender,url:'https://wrong.example/post'}, {...sender,tab:{id:5,incognito:true}}]) {
    await assert.rejects(route({type:'panelFiles.status'}, invalid));
    await assert.rejects(route(request, invalid));
  }
  await assert.rejects(route(request, sender), /权限|授权/);
  handle = null;
  assert.equal((await route(request, sender)).unconfigured, true);
  for (const lines of [['纯文本\n'], [line.replace(sender.url,'https://elsewhere.example/')], [line + line]]) {
    await assert.rejects(route({...request,lines}, sender));
  }
});
