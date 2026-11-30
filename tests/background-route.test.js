import test from 'node:test';
import assert from 'node:assert/strict';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';

await import('../lib/auth-session.js');
const batchSender = { id: 'test-extension', frameId: 0, url: 'chrome-extension://test-extension/batch/manager.html', tab: { id: 3, url: 'chrome-extension://test-extension/batch/manager.html' } }; // 批量命令只能来自顶层管理页。

function installBackgroundChrome(initial) {
  const storage = structuredClone(initial);
  let messageListener = null;
  let actionListener, storageListener, alarmListener;
  const startupListeners = []; // 浏览器启动允许批次与去重模块分别订阅。
  const alarms = new Map(), alarmCreates = [], alarmClears = []; // 记录维护实际完成，避免仅凭空表提前判定已清理。
  const tabs = [{ id: 1, windowId: 7, url: 'chrome://newtab/' }], notices = []; // 隔离的浏览器状态与发给工作台的通知。
  globalThis.indexedDB = new IDBFactory(); globalThis.IDBKeyRange = IDBKeyRange; // 让管理命令使用隔离的真实存储接口。
  globalThis.chrome = {
    runtime: {
      id: 'test-extension',
      getURL: path => 'chrome-extension://test-extension/' + path,
      async sendMessage(message) { notices.push(message); },
      onStartup: { addListener(listener) { startupListeners.push(listener); } },
      onMessage: {
        addListener(listener) {
          messageListener = listener;
        },
      },
      openOptionsPage() {},
    },
    action: { onClicked: { addListener(listener) { actionListener = listener; } } },
    alarms: { onAlarm: { addListener(listener) { alarmListener = listener; } },
      async get(name) { return alarms.get(name); },
      async create(name, options) { alarmCreates.push(name); alarms.set(name, { name, ...options }); },
      async clear(name) { alarmClears.push(name); return alarms.delete(name); } },
    declarativeNetRequest: { async updateSessionRules() {} },
    tabs: { onActivated: { addListener() {}, removeListener() {} }, onUpdated: { addListener() {}, removeListener() {} },
      async query() { return structuredClone(tabs); }, async create(options) { const tab = { id: tabs.length+1, ...options }; tabs.push(tab); return tab; }, async update() {} },
    windows: { async update() {} },
    storage: {
      onChanged: { addListener(listener) { storageListener = listener; } },
      local: {
        async get(key) {
          if (typeof key === 'string') return { [key]: structuredClone(storage[key]) };
          return structuredClone(storage);
        },
        async set(patch) {
          Object.assign(storage, structuredClone(patch));
        },
      },
    },
  };
  return {
    storage,
    tabs, notices, alarms, alarmCreates, alarmClears, alarm: name => alarmListener({ name }), startup: () => startupListeners.forEach(listener => listener()),
    click: tab => actionListener(tab), changed: change => storageListener?.(change, 'local'),
    get listener() {
      return messageListener;
    },
  };
}

// 有限等待实际持久状态，失败时清理计时器，不遗留测试保活进程。
async function untilBackground(check) {
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('后台状态未在期限内推进');
}

test('577页批次的普通进度不重读历史或重复查询告警，多批次重启仍清理告警', async t => {
  const env = installBackgroundChrome({});
  const { createBatch } = await import('../batch/model.js');
  const { createBatchStore } = await import('../batch/store.js');
  const store = createBatchStore(); // 使用真实存储，统计后台对批次历史的整表读取。
  const batches = [577, 1].map((count, index) => {
    const batch = createBatch({ windowId: 7, tabs: Array.from({ length: count }, (_, i) => ({ id: i + 20, url: `https://fixture.test/${index}/${i}` })) });
    batch.status = 'running'; batch.mode = 'purchase'; return batch;
  });
  for (const batch of batches) await store.putBatch(batch);
  let historyReads = 0, alarmLookups = 0; // 只观测有成本的浏览器/存储边界，不替换业务行为。
  const getAll = IDBObjectStore.prototype.getAll, getAlarm = chrome.alarms.get;
  t.mock.method(IDBObjectStore.prototype, 'getAll', function (...args) {
    if (this.name === 'batches') historyReads++;
    return getAll.apply(this, args);
  });
  chrome.alarms.get = (...args) => { alarmLookups++; return getAlarm(...args); };
  await import('../background.js?progress-alarm-cost');
  await send(env.listener, { type: 'batch.get', batchId: batches[0].id }, batchSender);
  await untilBackground(() => env.alarms.has('netdisk-saver-batch'));
  const readsBefore = historyReads, lookupsBefore = alarmLookups;
  for (let i = 0; i < 8; i++) assert.equal((await send(env.listener,
    { type: 'batch.log', batchId: batches[i % 2].id, stage: '扫描', message: `进度${i}` }, batchSender)).ok, true);
  assert.equal(historyReads, readsBefore, '普通进度不能整表读取所有历史批次');
  assert.equal(alarmLookups, lookupsBefore, '告警需求未变化，不重复调用浏览器告警API');
  env.startup();
  await untilBackground(async () => (await store.getBatch(batches[0].id)).status === 'paused' && (await store.getBatch(batches[1].id)).status === 'paused');
  await untilBackground(() => !env.alarms.has('netdisk-saver-batch'));
});

test('后台休眠后首次恢复非活动历史批次，清理遗留告警', async () => {
  const env = installBackgroundChrome({});
  const { createBatch } = await import('../batch/model.js');
  const { createBatchStore } = await import('../batch/store.js');
  const batch = createBatch({ windowId: 7, tabs: [] }); batch.status = 'paused';
  await createBatchStore().putBatch(batch);
  env.alarms.set('netdisk-saver-batch', { name: 'netdisk-saver-batch' });
  await import('../background.js?inactive-recovery-alarm');
  assert.equal((await send(env.listener, { type: 'batch.get', batchId: batch.id }, batchSender)).ok, true);
  await untilBackground(() => !env.alarms.has('netdisk-saver-batch'));
});

test('手动暂停只移除本批次唤醒需求，其他待确认批次保留告警而达到上限的不保留', async () => {
  const env = installBackgroundChrome({});
  const { createBatch, addExtraction } = await import('../batch/model.js');
  const { createBatchStore } = await import('../batch/store.js');
  const store = createBatchStore(), batches = []; // 两个仍可确认批次与一个已达确认上限批次。
  for (const attempts of [4, 4, 5]) {
    let batch = createBatch({ windowId: 7, tabs: [{ id: 30, url: 'https://fixture.test/confirmation' }] });
    batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [{ url: 'https://pan.baidu.com/s/1Test' }] });
    batch.mode = 'auto'; batch.status = 'waiting';
    Object.assign(batch.resources[0], { status: 'pending_confirmation', confirmAttempts: attempts, nextCheckAt: Date.now() + 3600000,
      chunks:[{id:'段',status:'pending',operationId:'原请求',receipt:{platform:'baidu',taskId:'123',expectedIds:['1']}}] }); // 只有可查询的任务才需要继续唤醒。
    await store.putBatch(batch); batches.push(batch);
  }
  await import('../background.js?multi-confirmation-pause');
  await send(env.listener, { type: 'batch.get', batchId: batches[0].id }, batchSender);
  await untilBackground(() => env.alarms.has('netdisk-saver-batch'));
  try {
    assert.equal((await send(env.listener, { type: 'batch.command', batchId: batches[0].id, command: 'pause' }, batchSender)).ok, true);
    assert.equal(env.alarms.has('netdisk-saver-batch'), true, '第二批次仍待确认，不能清除共用告警');
    assert.equal((await send(env.listener, { type: 'batch.command', batchId: batches[1].id, command: 'pause' }, batchSender)).ok, true);
    await untilBackground(() => !env.alarms.has('netdisk-saver-batch'));
    assert.equal((await store.getBatch(batches[2].id)).resources[0].confirmAttempts, 5);
  } finally {
    // 暂停并排空调度器，取消测试中用于未来确认的短期计时器。
    for (const batch of batches) await send(env.listener, { type: 'batch.command', batchId: batch.id, command: 'pause' }, batchSender);
  }
});

test('所有网页均已扫描时，后台重建也保留只读网盘核验的唤醒，暂停后释放', async () => {
  const env = installBackgroundChrome({}), {createBatch, addExtraction} = await import('../batch/model.js');
  const {createBatchStore} = await import('../batch/store.js'), store = createBatchStore();
  let batch = createBatch({windowId:7,tabs:[{id:12,url:'https://fixture.test/done'}]});
  batch = addExtraction(batch, batch.pages[0].id, {url:batch.pages[0].url,links:[{url:'https://pan.baidu.com/s/1VerifyAlarm'}]});
  Object.assign(batch,{mode:'verifySaved',status:'running',verificationRun:'核验轮'});
  batch.resources[0].saveVerification = {runId:'核验轮',status:'queued'};
  await store.putBatch(batch); await import('../background.js?restore-read-only-verification');
  await send(env.listener,{type:'batch.get',batchId:batch.id},batchSender);
  try { await untilBackground(() => env.alarms.has('netdisk-saver-batch')); }
  finally { await send(env.listener,{type:'batch.command',batchId:batch.id,command:'pause'},batchSender); }
  await untilBackground(() => !env.alarms.has('netdisk-saver-batch'));
});

test('工作台广播永不回复时，购买仍结束只读检查且分钟告警不被进度推迟', async () => {
  const env = installBackgroundChrome({});
  const { createBatch, addExtraction } = await import('../batch/model.js');
  const { createBatchStore } = await import('../batch/store.js');
  const store = createBatchStore(); // 与本次后台共用隔离 IndexedDB，直接核验持久结果。
  let batch = createBatch({ windowId: 7, tabs: [{ id: 21, windowId: 7, url: 'https://fixture.test/thread-1-1-1.html' }] });
  batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [], purchaseRequired: true });
  batch.status = 'completed'; batch.settings.delaySeconds = 0;
  await store.putBatch(batch);
  chrome.runtime.sendMessage = message => { env.notices.push(message); return new Promise(() => {}); };
  chrome.tabs.get = async () => { throw new Error('测试只读检查终止，绝不发送购买'); };
  await import('../background.js?unanswered-purchase-notice');
  const response = send(env.listener, { type: 'batch.command', batchId: batch.id, command: 'start', mode: 'purchase', confirmPurchase: true }, batchSender);
  await untilBackground(async () => (await store.getBatch(batch.id)).pages[0].scanIssue === 'purchase_not_sent');
  assert.equal((await response).ok, true);
  await untilBackground(async () => (await store.getBatch(batch.id)).status === 'completed');
  assert.ok(env.notices.length >= 3, '恢复、开始、购买进度均已广播');
  await untilBackground(() => env.alarmCreates.includes('netdisk-saver-batch'));
  assert.equal(env.alarmCreates.filter(name => name === 'netdisk-saver-batch').length, 1);
  await untilBackground(() => !env.alarms.has('netdisk-saver-batch'));
});

test('恢复已有运行批次保留原分钟告警，真实浏览器重启仍暂停购买', async () => {
  const env = installBackgroundChrome({});
  const { createBatch, addExtraction } = await import('../batch/model.js');
  const { createBatchStore } = await import('../batch/store.js');
  const store = createBatchStore(); // 初始化为未发送购买的运行批次，不能主动调度。
  let batch = createBatch({ windowId: 7, tabs: [{ id: 22, url: 'https://fixture.test/thread-2-1-1.html' }] });
  batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [], purchaseRequired: true });
  batch.mode = 'purchase'; batch.status = 'running'; await store.putBatch(batch);
  env.alarms.set('netdisk-saver-batch', { name: 'netdisk-saver-batch', periodInMinutes: 1, scheduledTime: 123 });
  await import('../background.js?existing-batch-alarm');
  const result = await send(env.listener, { type: 'batch.get', batchId: batch.id }, batchSender);
  assert.equal(result.batch.status, 'running');
  await untilBackground(() => env.notices.length > 0);
  assert.equal(env.alarmCreates.length, 0);
  assert.equal(env.alarms.get('netdisk-saver-batch').scheduledTime, 123);
  env.startup();
  await untilBackground(async () => (await store.getBatch(batch.id)).status === 'paused');
  await untilBackground(() => !env.alarms.has('netdisk-saver-batch'));
});

test('分钟告警查询无回音时不阻塞购买状态提交，迟到维护按最新完成状态清理', async () => {
  const env = installBackgroundChrome({});
  const { createBatch, addExtraction } = await import('../batch/model.js');
  const { createBatchStore } = await import('../batch/store.js');
  const store = createBatchStore(); // 核验真实存储，而不是告警模拟调用次数。
  let batch = createBatch({ windowId: 7, tabs: [{ id: 23, url: 'https://fixture.test/thread-3-1-1.html' }] });
  batch = addExtraction(batch, batch.pages[0].id, { url: batch.pages[0].url, links: [], purchaseRequired: true });
  batch.status = 'completed'; batch.settings.delaySeconds = 0; await store.putBatch(batch);
  let finishLookup, lookupStarted = false; // 暂扣浏览器告警应答，最终释放以排空本次维护。
  chrome.alarms.get = () => { lookupStarted = true; return new Promise(resolve => { finishLookup = resolve; }); };
  chrome.tabs.get = async () => { throw new Error('只读检查结束，不发送购买'); };
  await import('../background.js?unanswered-alarm-lookup');
  const response = send(env.listener, { type: 'batch.command', batchId: batch.id, command: 'start', mode: 'purchase', confirmPurchase: true }, batchSender);
  let clearsBeforeRelease;
  try {
    await untilBackground(() => lookupStarted);
    await untilBackground(async () => (await store.getBatch(batch.id)).status === 'completed' &&
      (await store.getBatch(batch.id)).pages[0].scanIssue === 'purchase_not_sent');
    assert.equal((await response).ok, true);
    clearsBeforeRelease = env.alarmClears.length;
  } finally { finishLookup?.(); }
  await untilBackground(() => env.alarmClears.length > clearsBeforeRelease);
  await untilBackground(() => !env.alarms.has('netdisk-saver-batch'));
});

async function send(listener, message, sender = { id: 'test-extension', frameId: 1, url: 'chrome-extension://test-extension/options/settings.html', tab: { id: 3, url: 'chrome-extension://test-extension/batch/manager.html' } }) {
  return new Promise((resolve) => {
    const asyncResponse = listener(message, sender, resolve);
    assert.equal(asyncResponse, true);
  });
}

test('clearAuth removes only the selected platform snapshot', async () => {
  const env = installBackgroundChrome({
    settings: { rootPath: '/keep' },
    baidu: { keep: true },
    pikpak: { auth: { sessionId: 'p' } },
  });
  await import(`../background.js?route=${Date.now()}`);
  assert.equal(typeof env.listener, 'function');
  const response = await send(env.listener, { type: 'clearAuth', platform: 'pikpak' });
  assert.equal(response.ok, true);
  assert.equal(env.storage.pikpak.auth, null);
  assert.equal(env.storage.pikpak.lastAuthError, 'user_cleared');
  assert.equal(env.storage.baidu.keep, true);
  assert.equal(env.storage.settings.rootPath, '/keep');
});

test('去重状态只能由工作台去重分区读取，内容页不能提交回收或清除账号', async () => {
  const env = installBackgroundChrome({ pikpak: { auth: { userId: 'test-user' } } });
  await import(`../background.js?route=${Date.now()}-workbench`);
  const sender = { id: 'test-extension', frameId: 1, url: 'chrome-extension://test-extension/dedup/dashboard/index.html', tab: { id: 3, url: 'chrome-extension://test-extension/batch/manager.html?view=dedup' } };
  assert.equal((await send(env.listener, { type: 'dedup.command', command: 'GET_STATE' }, sender)).ok, true);
  const web = { id: sender.id, url: 'https://fixture.test/', tab: { id: 5 } };
  for (const msg of [{ type: 'dedup.command', command: 'START_TRASH' }, { type: 'clearAuth', platform: 'pikpak' }]) assert.equal((await send(env.listener, msg, web)).ok, false);
  assert.equal(env.storage.pikpak.auth.userId, 'test-user');
});

test('clearAuth rejects platforms outside the allowlist', async () => {
  const env = installBackgroundChrome({ baidu: { keep: true } });
  await import(`../background.js?route=${Date.now()}-invalid`);
  const response = await send(env.listener, { type: 'clearAuth', platform: 'baidu' });
  assert.equal(response.ok, false);
  assert.equal(env.storage.baidu.keep, true);
});

test('validateLink: 迅雷通过官方只读分享获取资源名', async t => {
  t.mock.method(globalThis,'fetch',async(url,opts)=>{assert.equal(new URL(url).origin,'https://api-pan.xunlei.com');assert.equal(opts.method || 'GET','GET'); return new Response(JSON.stringify({share_status:'OK',share_title:'示例文件',file_count:1}));});
  const env = installBackgroundChrome({});
  await import(`../background.js?route=${Date.now()}-xunlei-validate`);
  const response = await send(env.listener, {
    type: 'validateLink',
    text: 'https://pan.xunlei.com/s/xunlei-example?pwd=x1y2',
  });
  assert.equal(response.ok,true); assert.equal(response.title,'示例文件'); assert.equal(response.platform,'xunlei');
});

test('迅雷登录跳到迅雷官网；无法连接官网时单页保存失败且未提交', async () => {
  const env = installBackgroundChrome({});
  await import(`../background.js?route=${Date.now()}-xunlei-save`);
  await send(env.listener,{type:'openLogin',platform:'xunlei'});
  assert.equal(env.tabs.at(-1).url,'https://pan.xunlei.com/');
  const response = await send(env.listener, {
    type: 'saveLink',
    text: 'https://pan.xunlei.com/s/xunlei-example?pwd=x1y2',
    dirPath: '/网盘快存/测试',
  });
  assert.equal(response.ok,false);assert.equal(response.retrySafe,true);assert.equal(response.pending,false);
  assert.match(response.message,/迅雷|官网/);
});

test('PikPak 登录入口直接打开个人云盘，无痕单页不得使用普通账号转存',async()=>{
  const env=installBackgroundChrome({});
  await import('../background.js?route=pikpak-web-login');
  await send(env.listener,{type:'openLogin',platform:'pikpak'});
  assert.equal(env.tabs.at(-1).url,'https://mypikpak.com/drive/all');
  const result=await send(env.listener,{type:'saveLink',text:'https://mypikpak.com/s/sample',dirPath:'/归档'},{tab:{id:43,incognito:true}});
  assert.equal(result.ok,false);assert.equal(result.retrySafe,true);assert.match(result.message,/普通窗口/);
});

test('工具栏的真实注册回调只开一个工作台，来源可为内置页', async () => {
  const env = installBackgroundChrome({});
  await import('../background.js?workbench-action');
  await Promise.all([env.click(env.tabs[0]), env.click(env.tabs[0])]);
  assert.equal(env.tabs.length, 2); assert.equal(new URL(env.tabs[1].url).pathname, '/batch/manager.html');
  assert.equal(env.notices.length, 0);
});

test('账号变更只向工作台发无凭据的失效通知，同账号刷新无多余通知', async () => {
  const env = installBackgroundChrome({});
  await import('../background.js?account-notice');
  const a = { accountEpoch:'a',auth:{userId:'a',deviceId:'local',accessToken:'fake',accessExpiresAt:123} };
  const b = { accountEpoch:'b',auth:{userId:'b',deviceId:'local',accessToken:'secret-fake',accessExpiresAt:456} };
  await env.changed({pikpak:{oldValue:a,newValue:{...a,auth:{...a.auth,accessToken:'renewed'}}}});
  await env.changed({pikpak:{oldValue:a,newValue:b}});
  assert.deepEqual(env.notices, [{type:'workbench.accountChanged'}]);
});

test('单页转存仅在明确未提交时可重试；百度 POST 已发出后断线属待核对', async t => {
  const env = installBackgroundChrome({}); chrome.cookies = { get: async () => ({ value:'fixture' }) };
  await import('../background.js?transfer-checkpoint');
  const msg = {type:'saveLink',text:'https://pan.baidu.com/s/1fixture?pwd=test',dirPath:'/验证'};
  let phase = 'before', posts = 0;
  t.mock.method(globalThis, 'fetch', async (address, opts = {}) => {
    const path = new URL(address).pathname;
    if (path === '/share/verify') return Response.json({errno:phase === 'before' ? -12 : 0});
    if (path === '/share/list') return Response.json({errno:0,share_id:12,uk:21,list:[{fs_id:4,isdir:0,server_filename:'测试文件'}]});
    if (path === '/api/gettemplatevariable') return Response.json({result:{bdstoken:'test'}});
    if (path === '/api/create') return Response.json({errno:0,path:new URLSearchParams(opts.body).get('path')});
    if (path === '/share/transfer') { posts++; throw new Error('模拟提交后断开'); }
    throw new Error('未声明的测试请求');
  });
  const first = await send(env.listener,msg); assert.equal(first.retrySafe,true); assert.equal(posts,0);
  phase='after'; const second=await send(env.listener,msg); assert.equal(second.pending,true); assert.equal(second.retrySafe,false); assert.equal(posts,1);
});
