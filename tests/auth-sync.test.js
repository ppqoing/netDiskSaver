import test from 'node:test';
import assert from 'node:assert/strict';

await import('../lib/auth-session.js');

function installStorage(initial = {}) {
  const data = structuredClone(initial);
  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          if (typeof key === 'string') return { [key]: structuredClone(data[key]) };
          return structuredClone(data);
        },
        async set(patch) {
          Object.assign(data, structuredClone(patch));
        },
      },
    },
  };
  return data;
}

const baseSnapshot = {
  schemaVersion: 2,
  platform: 'pikpak',
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  userId: 'user-1',
  clientId: 'web-client',
  deviceId: 'device-1',
  deviceSign: '',
  captchaToken: 'captcha-1',
  accessIssuedAt: 100,
  accessExpiresAt: 200,
  sourceKey: 'auth',
  capturedAt: 100,
  sessionId: 'pikpak:user-1:web-client:device-1:auth',
};

test('PikPak stores a versioned auth snapshot atomically', async () => {
  const storage = installStorage();
  const api = await import(`../api/pikpak.js?sync=${Date.now()}-p`);
  assert.equal(typeof api.saveAuthSnapshot, 'function');
  await api.saveAuthSnapshot(baseSnapshot);
  assert.deepEqual(storage.pikpak.auth, baseSnapshot);
  assert.equal(storage.pikpak.lastAuthError, null);
});

test('a changed access token clears omitted stale captcha state', async () => {
  const storage = installStorage({ pikpak: { auth: baseSnapshot } });
  const api = await import(`../api/pikpak.js?sync=${Date.now()}-changed`);
  await api.saveAuthSnapshot({
    ...baseSnapshot,
    accessToken: 'access-2',
    refreshToken: 'refresh-2',
    captchaToken: '',
    capturedAt: 200,
  });
  assert.equal(storage.pikpak.auth.accessToken, 'access-2');
  assert.equal(storage.pikpak.auth.refreshToken, 'refresh-2');
  assert.equal(storage.pikpak.auth.captchaToken, '');
});
