import test from 'node:test';
import assert from 'node:assert/strict';

await import('../lib/auth-session.js');
import { WEB_PIKPAK_CLIENT_ID, loadPlatformApi, makeJwt, makeSnapshot } from './helpers/platform-mock.js';

test('valid access token checks about without refreshing or eager captcha init', async () => {
  const snapshot = makeSnapshot('pikpak');
  const { api, requests } = await loadPlatformApi('pikpak', snapshot, [{ quota: { usage: '0' } }]);
  const result = await api.checkLogin();
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://api-drive.mypikpak.com/drive/v1/about');
  assert.equal(requests.some((request) => request.url.includes('/v1/auth/token')), false);
  assert.equal(requests.some((request) => request.url.includes('/shield/captcha/init')), false);
});

test('does not send a drive request without synchronized device context', async () => {
  const snapshot = makeSnapshot('pikpak', { deviceId: '' });
  const { api, requests } = await loadPlatformApi('pikpak', snapshot, []);
  const result = await api.checkLogin();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing_device_context');
  assert.equal(requests.length, 0);
});

test('persists a rotated refresh token', async () => {
  const expired = makeSnapshot('pikpak', { accessExpiresAt: Date.now() - 1 });
  const freshAccess = makeJwt({
    sub: 'user-1',
    client_id: WEB_PIKPAK_CLIENT_ID,
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const { api, requests, storage } = await loadPlatformApi('pikpak', expired, [
    { access_token: freshAccess, refresh_token: 'rotated-r', sub: 'user-1' },
    { quota: { usage: '0' } },
  ]);
  assert.equal((await api.checkLogin()).ok, true);
  assert.equal(requests.filter((request) => request.url.includes('/v1/auth/token')).length, 1);
  assert.equal(storage.pikpak.auth.accessToken, freshAccess);
  assert.equal(storage.pikpak.auth.refreshToken, 'rotated-r');
  assert.equal(storage.pikpak.auth.sessionId, expired.sessionId);
});

test('code 7 is not retried and becomes refresh_rejected', async () => {
  const expired = makeSnapshot('pikpak', { accessExpiresAt: Date.now() - 1 });
  const { api, requests, storage } = await loadPlatformApi('pikpak', expired, [
    { error_code: 7, error: 'invalid_grant', error_description: 'refresh rejected' },
  ]);
  const result = await api.checkLogin();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'refresh_rejected');
  assert.equal(requests.filter((request) => request.url.includes('/v1/auth/token')).length, 1);
  assert.equal(storage.pikpak.auth, null);
  assert.equal(result.message.includes(expired.refreshToken), false);
});

test('captcha code 9 initializes once with the same web identity and retries once', async () => {
  const snapshot = makeSnapshot('pikpak', { captchaToken: 'ck0.old' });
  const { api, requests, storage } = await loadPlatformApi('pikpak', snapshot, [
    { error_code: 9 },
    { captcha_token: 'ck0.new', expires_in: 300 },
    { quota: { usage: '0' } },
  ]);
  const result = await api.checkLogin();
  assert.equal(result.ok, true);
  assert.equal(requests.filter((request) => request.url.includes('/shield/captcha/init')).length, 1);
  const captchaRequest = requests.find((request) => request.url.includes('/shield/captcha/init'));
  assert.equal(
    captchaRequest.url,
    `https://user.mypikpak.com/v1/shield/captcha/init?client_id=${WEB_PIKPAK_CLIENT_ID}`
  );
  assert.equal(captchaRequest.headers['X-Client-ID'], WEB_PIKPAK_CLIENT_ID);
  assert.equal(captchaRequest.headers['X-Device-ID'], snapshot.deviceId);
  const captchaBody = JSON.parse(captchaRequest.body);
  // init 入参 captcha_token 必须为空（旧 token 会被拒签），timestamp 为当前时间
  assert.equal(captchaBody.captcha_token, '');
  assert.ok(Math.abs(Number(captchaBody.meta.timestamp) - Date.now()) < 60_000);
  assert.equal(storage.pikpak.auth.captchaToken, 'ck0.new');
});

test('uses the current mypikpak.com drive origin for share validation', async () => {
  const snapshot = makeSnapshot('pikpak');
  const { api, requests } = await loadPlatformApi('pikpak', snapshot, [
    { share_status: 'OK', pass_code_token: 'pass-token' },
    { share_status: 'OK', files: [{ id: 'file-1', name: 'resource' }] },
  ]);
  const result = await api.validate({ shareId: 'share-1', pwd: '' });
  assert.equal(result.ok, true);
  assert.equal(requests.every((request) => request.url.startsWith('https://api-drive.mypikpak.com/')), true);
});

test('rejects an unknown PikPak client before refresh', async () => {
  const expired = makeSnapshot('pikpak', { clientId: 'unknown-client', accessExpiresAt: Date.now() - 1 });
  const { api, requests } = await loadPlatformApi('pikpak', expired, []);
  const result = await api.checkLogin();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'client_mismatch');
  assert.equal(requests.length, 0);
});

test('redacts token-shaped values from PikPak API errors', async () => {
  const snapshot = makeSnapshot('pikpak');
  const { api } = await loadPlatformApi('pikpak', snapshot, [
    { error_code: 99, error_description: `rejected ${snapshot.accessToken}` },
  ]);
  const result = await api.checkLogin();
  assert.equal(result.ok, false);
  assert.equal(result.message.includes(snapshot.accessToken), false);
  assert.equal(result.message.includes('[凭证已隐藏]'), true);
});
