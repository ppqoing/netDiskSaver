import test from 'node:test';
import assert from 'node:assert/strict';
import {collectInventory} from '../lib/share-inventory.js';
import * as verify from '../batch/verify-directory.js';

// 合成源文件、目标文件和目录，绝不触发实际网盘保存。
const entry = (id,name,bytes='10',kind='file') => ({id,name,bytes,kind});
const check = (provider,row) => verify.verifySavedDirectory(provider,{},row,'/共用',{});
const share = entries => ({ok:true,inventoryComplete:true,entries});

test('旧批次不用回执或论坛标题，用当前分享的真实名字和大小逐个核对', async () => {
  const provider = {inspectShare:async()=>share([entry('1','原件.zip'),entry('2','图.jpg')]),
    listSavedDirectory:async()=>[entry('a','原件.zip'),entry('b','图.jpg','11')]};
  const result = await check(provider,{name:'自定义备注',chunks:[{entryIds:['1','2']}]});
  assert.equal(result.status,'partial'); assert.deepEqual(result.confirmedIds,['1']);
  assert.equal((await check(provider,{chunks:[{entryIds:['已被替换']}]})).status,'unconfirmed');
});

test('存在同名的空文件夹或无关文件不算；嵌套文件确实匹配才算找到，查询失败不能算缺失', async () => {
  const source = await collectInventory({readPage:async ({parentId}) => ({items:!parentId ? [entry('t','相册',null,'folder')]
    : parentId === 't' ? [entry('u','高清',null,'folder')] : [entry('i','照片.jpg')]})});
  const row = {expectedEntries:verify.snapshotExpectedEntries({...source,ok:true})};
  const tree = {'/共用':[entry('m','相册',null,'folder')],'/共用/相册':[entry('n','高清',null,'folder')],'/共用/相册/高清':[]};
  const provider = {listSavedDirectory:async path=>tree[path]};
  assert.equal((await check(provider,row)).status,'not_found');
  tree['/共用/相册/高清']=[entry('k','另一张.jpg')];
  assert.equal((await check(provider,row)).status,'not_found');
  tree['/共用/相册/高清']=[entry('k','照片.jpg')];
  assert.equal((await check(provider,row)).status,'confirmed');
  provider.listSavedDirectory=async()=>{throw new Error('需要登录')};
  assert.equal((await check(provider,row)).status,'unconfirmed');
});

test('本地只有百度同步回执时也重读实际目标，支持网盘在同名时重命名；回执本身不证明文件仍在', async () => {
  const row = {chunks:[{entryIds:['7'],receipt:{platform:'baidu',expectedIds:['7'],destination:{path:'/共用'},
    syncEvidence:{version:1,count:1,targetPaths:['/共用/文件(1).zip']}}}]};
  const provider={listSavedDirectory:async()=>[entry('a','文件(1).zip')]};
  assert.equal((await check(provider,row)).status,'confirmed');
  provider.listSavedDirectory=async()=>[];
  assert.equal((await check(provider,row)).status,'not_found');
});
