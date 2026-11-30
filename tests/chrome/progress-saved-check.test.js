import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { launchFixture } from './helpers/batch-browser.js';

// 该用例只使用扩展内部合成批次，不打开用户窗口，也不提交真实网盘请求。
const comparisonRoot = process.env.PROGRESS_TEST_EXTENSION_DIR;

async function seedBatch(page) {
  return page.evaluate(async () => {
    const { createBatch, addExtraction } = await import('./model.js');
    const { createBatchStore } = await import('./store.js');
    const own = await chrome.tabs.getCurrent();
    let batch = createBatch({
      id: 'progress-and-save-check', windowId: own.windowId,
      tabs: [
        { id: 810001, url: 'http://127.0.0.1/progress/a', title: '进度网页一' },
        { id: 810002, url: 'http://127.0.0.1/progress/b', title: '进度网页二' },
        { id: 810003, url: 'http://127.0.0.1/progress/c', title: '进度网页三' },
      ],
    });
    for (const [index, page] of batch.pages.entries()) {
      batch = addExtraction(batch, page.id, {
        url: page.url, title: page.title,
        // 使用固定尾号，避免 UUID 改变时资源身份随测试随机变化。
        links: [{ url: `https://pan.baidu.com/s/1Progress${index + 1}` }],
      });
    }
    // 三条都使用云端方式：完整任务回执、无回执的旧提交、完全未提交各一条。
    for (const row of batch.resources) row.mode = 'cloud';
    for (const [i,row] of batch.resources.entries()) {
      row.dirPath = batch.groups[i].dirPath = ['/核验','/空目录','/不可读'][i];
      row.expectedEntries = [{id:'101',name:'合成文件.zip',kind:'file',bytes:'99'}];
    }
    batch.resources[0].status = 'cloud_saved';
    batch.resources[0].chunks = [{ id:'part1', status:'confirmed', entryIds:['101'], operationId:'history-op-1',
      receipt:{platform:'baidu', taskId:'history-task-1', shareId:'1', ownerId:'2', expectedIds:['101'], destination:{path:'/核验'}} }];
    batch.resources[1].status = 'pending_confirmation';
    batch.resources[1].confirmAttempts = 1;
    batch.resources[1].chunks = [];
    batch.resources[2].status = 'ready';
    batch.resources[2].chunks = [];
    batch.pages.forEach((item) => { item.status = 'done'; item.purchaseRequired = false; });
    batch.mode = 'auto'; batch.status = 'completed';
    await createBatchStore().putBatch(batch);
    return batch.id;
  });
}

test('Edge 批量组号和当前进度在筛选后保持稳定，并可只读核验历史保存结果', { timeout: 60000 }, async (t) => {
  const requests = [];
  const env = await launchFixture(t, {
    edge: true,
    root: comparisonRoot ? resolve(comparisonRoot) : undefined,
    handleRequest(request, response) {
      requests.push(request.url);
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); response.end('fixture');
    },
  });
  const seed = await env.browser.newPage();
  await seed.goto(env.origin + '/batch/manager.html');
  const batchId = await seedBatch(seed);
  // 隔离后台只接受下面两类 GET；保存、建目录、购买请求即使被错误发出也无法离开夹具。
  await env.worker.evaluate(() => {
    globalThis.testCloudReads = [];
    globalThis.fetch = async (uri, options = {}) => {
      const url = new URL(uri), method = options.method || 'GET';
      globalThis.testCloudReads.push(method + ' ' + url.pathname);
      if (method !== 'GET' || url.hostname !== 'pan.baidu.com') throw new Error('非只读测试请求');
      if (url.pathname === '/api/list') {
        const dir = url.searchParams.get('dir');
        if (dir === '/空目录') return Response.json({errno:0,list:[]});
        if (dir === '/不可读') return Response.json({errno:-6});
        if (dir === '/核验') return Response.json({errno:0,list:[{fs_id:77,server_filename:'合成文件.zip',isdir:0,size:99,path:'/核验/合成文件.zip'}]});
      }
      throw new Error('夹具未声明的请求');
    };
  });

  const manager = await env.browser.newPage();
  await manager.goto(env.origin + '/batch/manager.html?batchId=' + batchId);
  await manager.waitForSelector('.resource-group');
  await manager.waitForFunction(() => document.querySelectorAll('.group-number').length === 3);
  assert.deepEqual(await manager.$$eval('.group-number', nodes => nodes.map(node => node.textContent.trim())), ['组 1', '组 2', '组 3']);
  assert.equal(await manager.$eval('#batch-progress', node => !node.hidden), true);
  assert.match(await manager.$eval('#progress-count', node => node.textContent), /\d+\s*\/\s*\d+/);
  assert.match(await manager.$eval('#progress-activity', node => node.textContent), /待云端确认.*组 2/);
  assert.equal(await manager.$$eval('.group-progress', nodes => nodes.length), 3);

  // 过滤只隐藏组，不重新给剩余组编号；attention 过滤只留下第二组。
  await manager.select('#filter', 'attention');
  await manager.waitForFunction(() => document.querySelectorAll('.group-number').length === 1);
  assert.deepEqual(await manager.$$eval('.group-number', nodes => nodes.map(node => node.textContent.trim())), ['组 2']);
  await manager.select('#filter', 'all');
  await manager.waitForFunction(() => document.querySelectorAll('.group-number').length === 3);
  assert.deepEqual(await manager.$$eval('.group-number', nodes => nodes.map(node => node.textContent.trim())), ['组 1', '组 2', '组 3']);

  // 用原生更新模拟两组同时扫描：未扫描页必须仍是 queued，顶部活动组与分子/分母随状态变化。
  await seed.evaluate(async (id) => {
    const { createBatchStore } = await import('./store.js');
    await createBatchStore().updateBatch(id, batch => {
      batch.mode = 'scan'; batch.status = 'running';
      batch.pages[0].status = 'loading'; batch.pages[1].status = 'loading'; batch.pages[2].status = 'queued';
      return batch;
    });
    await chrome.runtime.sendMessage({ type: 'batch.updated', batchId: id });
  }, batchId);
  await manager.waitForFunction(() => /扫描 0\/3 页/.test(document.querySelector('#progress-count')?.textContent || ''));
  assert.match(await manager.$eval('#progress-activity', node => node.textContent), /组 1、组 2/);
  const beforeComplete = await manager.evaluate(async id => {
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id });
    return batch.pages.map(page => page.status);
  }, batchId);
  assert.deepEqual(beforeComplete, ['loading', 'loading', 'queued']);
  await seed.evaluate(async (id) => {
    const { createBatchStore } = await import('./store.js');
    await createBatchStore().updateBatch(id, batch => {
      batch.status = 'completed'; batch.pages.forEach(page => { page.status = 'done'; });
      return batch;
    });
    await chrome.runtime.sendMessage({ type: 'batch.updated', batchId: id });
  }, batchId);
  await manager.waitForFunction(() => /3\s*\/\s*3/.test(document.querySelector('#progress-count')?.textContent || ''));
  await seed.evaluate(async id => {
    const {createBatchStore} = await import('./store.js');
    await createBatchStore().updateBatch(id, batch => { batch.status='paused'; batch.pages[2].status='queued'; return batch; });
    await chrome.runtime.sendMessage({type:'batch.updated',batchId:id});
  },batchId);
  await manager.waitForFunction(() => /扫描 2\/3 页/.test(document.querySelector('#progress-count').textContent));

  // 新按钮只检查已有回执/状态，不能启动扫描、购买或保存；结果必须落在对应资源行。
  await manager.waitForSelector('#verify-saved');
  assert.equal(await manager.$eval('#verify-saved', node => node.disabled), false);
  await manager.click('#verify-saved');
  await manager.waitForFunction(() => /网盘保存核验 3\/3 条/.test(document.querySelector('#progress-count').textContent));
  const verification = await manager.$$eval('.save-verification', nodes => nodes.map(node => node.textContent));
  assert.deepEqual(verification, ['网盘核验：目录内已找到','网盘核验：未找到','网盘核验：无法核对']);
  const after = await manager.evaluate(async id => {
    const { batch } = await chrome.runtime.sendMessage({ type: 'batch.get', batchId: id });
    return {mode:batch.mode, third:batch.pages[2].status, purchased:batch.pages.some(page => page.purchase),
      operations:batch.resources.flatMap(row => row.chunks.map(chunk => chunk.operationId))};
  }, batchId);
  assert.deepEqual(after, {mode:'verifySaved', third:'queued', purchased:false, operations:['history-op-1']});
  assert.deepEqual(await env.worker.evaluate(() => globalThis.testCloudReads), Array(3).fill('GET /api/list'));
  assert.equal(requests.length, 0, '没有访问任何来源网页');
});
