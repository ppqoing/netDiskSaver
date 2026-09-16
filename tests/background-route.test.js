import test from 'node:test';
import assert from 'node:assert/strict';

await import('../lib/auth-session.js');

function installBackgroundChrome(initial) {
  const storage = structuredClone(initial);
  let messageListener = null;
  globalThis.chrome = {
    runtime: {
      id: 'test-extension',
      onMessage: {
        addListener(listener) {
          messageListener = listener;
        },
      },
      openOptionsPage() {},
    },
    action: { onClicked: { addListener() {} } },
    declarativeNetRequest: { async updateSessionRules() {} },
    tabs: { async create() {} },
    storage: {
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
    get listener() {
      return messageListener;
    },
  };
}

async function send(listener, message, sender = { url: 'chrome-extension://test-extension/options/options.html' }) {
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

test('clearAuth rejects platforms outside the allowlist', async () => {
  const env = installBackgroundChrome({ baidu: { keep: true } });
  await import(`../background.js?route=${Date.now()}-invalid`);
  const response = await send(env.listener, { type: 'clearAuth', platform: 'baidu' });
  assert.equal(response.ok, false);
  assert.equal(env.storage.baidu.keep, true);
});

test('validateLink: 迅雷链接返回仅支持本地记录而不是后台异常', async () => {
  const env = installBackgroundChrome({});
  await import(`../background.js?route=${Date.now()}-xunlei-validate`);
  const response = await send(env.listener, {
    type: 'validateLink',
    text: 'https://pan.xunlei.com/s/xunlei-example?pwd=x1y2',
  });
  assert.deepEqual(response, {
    ok: false,
    message: '迅雷链接仅支持识别和本地记录，暂不支持校验或转存',
  });
});

test('saveLink: 迅雷链接返回仅支持本地记录而不是后台异常', async () => {
  const env = installBackgroundChrome({});
  await import(`../background.js?route=${Date.now()}-xunlei-save`);
  const response = await send(env.listener, {
    type: 'saveLink',
    text: 'https://pan.xunlei.com/s/xunlei-example?pwd=x1y2',
    dirPath: '/网盘快存/测试',
  });
  assert.deepEqual(response, {
    ok: false,
    message: '迅雷链接仅支持识别和本地记录，暂不支持校验或转存',
  });
});
