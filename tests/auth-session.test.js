import test from 'node:test';
import assert from 'node:assert/strict';

await import('../lib/auth-session.js');

const auth = globalThis.NSAuthSession;
const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'none' })}.${b64(claims)}.signature`;
const now = 1_800_000_000_000;

test('exposes the auth-session API', () => {
  assert.ok(auth);
  assert.equal(typeof auth.selectSnapshot, 'function');
  assert.equal(typeof auth.mergeSnapshot, 'function');
});

test('keeps access and refresh tokens inside one top-level storage item', () => {
  assert.ok(auth);
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600, iat: now / 1000, client_id: 'web' });
  const result = auth.selectSnapshot(
    [
      [
        'old-sdk',
        JSON.stringify({
          access_token: jwt({ sub: 'u1', exp: now / 1000 - 10 }),
          refresh_token: 'old-r',
        }),
      ],
      ['auth', JSON.stringify({ access_token: accessToken, refresh_token: 'new-r', device_id: 'd1' })],
    ],
    { platform: 'pikpak', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.accessToken, accessToken);
  assert.equal(result.snapshot.refreshToken, 'new-r');
  assert.equal(result.snapshot.deviceId, 'd1');
});

test('never combines nested tokens from different top-level items', () => {
  assert.ok(auth);
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600 });
  const result = auth.selectSnapshot(
    [
      ['access-only', JSON.stringify({ access_token: accessToken })],
      ['refresh-only', JSON.stringify({ refresh_token: 'wrong-r' })],
    ],
    { platform: 'xunlei', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.refreshToken, '');
});

test('groups exact direct token keys into one candidate', () => {
  assert.ok(auth);
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600 });
  const result = auth.selectSnapshot(
    [
      ['access_token', accessToken],
      ['refresh_token', 'direct-r'],
      ['device_id', 'direct-d'],
    ],
    { platform: 'pikpak', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.refreshToken, 'direct-r');
  assert.equal(result.snapshot.deviceId, 'direct-d');
  assert.equal(result.snapshot.sourceKey, 'direct');
});

test('supplements one credential object with unique direct web device context', () => {
  assert.ok(auth);
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600, client_id: 'web' });
  const result = auth.selectSnapshot(
    [
      ['credentials_web', JSON.stringify({ access_token: accessToken, refresh_token: 'credential-r' })],
      ['_deviceid', 'direct-device'],
      ['client_version', '1.92.68'],
    ],
    { platform: 'pikpak', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.refreshToken, 'credential-r');
  assert.equal(result.snapshot.deviceId, 'direct-device');
  assert.equal(result.snapshot.clientVersion, '1.92.68');
  assert.equal(result.snapshot.sourceKey, 'credentials_web');
});

test('derives Xunlei device id and sign from the web deviceid entry', () => {
  assert.ok(auth);
  const clientId = 'Xqp0kJBXWhwaTpB6';
  const deviceId = '0123456789abcdef0123456789abcdef';
  const deviceSign = `wdi10.${deviceId}xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx`;
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600, client_id: clientId });
  const result = auth.selectSnapshot(
    [
      ['credentials_web', JSON.stringify({ access_token: accessToken, refresh_token: 'credential-r' })],
      ['deviceid', deviceSign],
    ],
    { platform: 'xunlei', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.deviceId, deviceId);
  assert.equal(result.snapshot.deviceSign, deviceSign);
});

test('normalizes PikPak web deviceid to the final 32-character id', () => {
  assert.ok(auth);
  const clientId = 'YUMx5nI8ZU8Ap8pm';
  const deviceId = 'fedcba9876543210fedcba9876543210';
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600, client_id: clientId });
  const result = auth.selectSnapshot(
    [
      ['credentials_web', JSON.stringify({ access_token: accessToken, refresh_token: 'credential-r' })],
      ['deviceid', `web-prefix.${deviceId}ignored-suffix`],
    ],
    { platform: 'pikpak', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.deviceId, deviceId);
});

test('attaches the captcha token stored under the matching web client id', () => {
  assert.ok(auth);
  const clientId = 'Xqp0kJBXWhwaTpB6';
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600, client_id: clientId });
  const result = auth.selectSnapshot(
    [
      ['credentials_web', JSON.stringify({ access_token: accessToken, refresh_token: 'credential-r' })],
      ['_deviceid', 'direct-device'],
      [
        `captcha_${clientId}`,
        JSON.stringify({ token: 'ck0.web-captcha', expires_at: new Date(now + 300_000).toString() }),
      ],
    ],
    { platform: 'xunlei', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.captchaToken, 'ck0.web-captcha');
});

test('reports ambiguous direct device context instead of guessing', () => {
  assert.ok(auth);
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600 });
  const result = auth.selectSnapshot(
    [
      ['credentials_web', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
      ['device_id', 'device-one'],
      ['device_id', 'device-two'],
    ],
    { platform: 'pikpak', now }
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ambiguous_device_context');
});

test('derives the web device id from a unique device signature', () => {
  assert.ok(auth);
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600 });
  const deviceId = '0123456789abcdef0123456789abcdef';
  const result = auth.selectSnapshot(
    [
      ['credentials_web', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
      ['device_sign', `div101.${deviceId}signature`],
    ],
    { platform: 'xunlei', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.deviceId, deviceId);
});

test('selects the newest non-expired JWT', () => {
  assert.ok(auth);
  const older = jwt({ sub: 'u1', exp: now / 1000 + 300, iat: now / 1000 - 100 });
  const newer = jwt({ sub: 'u1', exp: now / 1000 + 900, iat: now / 1000 });
  const result = auth.selectSnapshot(
    [['auth', JSON.stringify({ access_token: [older, newer], refresh_token: 'r1' })]],
    { platform: 'xunlei', now }
  );
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.accessToken, newer);
});

test('reports ambiguity instead of guessing between equal token pairs', () => {
  assert.ok(auth);
  const accessToken = jwt({ sub: 'u1', exp: now / 1000 + 600, iat: now / 1000 });
  const result = auth.selectSnapshot(
    [
      ['one', JSON.stringify({ access_token: accessToken, refresh_token: 'r1' })],
      ['two', JSON.stringify({ access_token: accessToken, refresh_token: 'r2' })],
    ],
    { platform: 'pikpak', now }
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ambiguous_snapshot');
});

test('does not overwrite a refresh token with an empty same-session field', () => {
  assert.ok(auth);
  const current = {
    sessionId: 's1',
    accessToken: 'a1',
    refreshToken: 'r1',
    captchaToken: 'c1',
    accessIssuedAt: 10,
  };
  const merged = auth.mergeSnapshot(current, {
    sessionId: 's1',
    accessToken: 'a1',
    refreshToken: '',
    captchaToken: '',
    capturedAt: 20,
  });
  assert.equal(merged.refreshToken, 'r1');
  assert.equal(merged.captchaToken, 'c1');
});

test('clears stale captcha when a same-session access token changes', () => {
  assert.ok(auth);
  const current = { sessionId: 's1', accessToken: 'a1', refreshToken: 'r1', captchaToken: 'c1' };
  const merged = auth.mergeSnapshot(current, {
    sessionId: 's1',
    accessToken: 'a2',
    refreshToken: 'r2',
    captchaToken: '',
  });
  assert.equal(merged.captchaToken, '');
});

test('builds a stable session id across access-token renewal', () => {
  assert.ok(auth);
  const first = jwt({ sub: 'u1', client_id: 'web', exp: now / 1000 + 300, iat: now / 1000 });
  const second = jwt({ sub: 'u1', client_id: 'web', exp: now / 1000 + 900, iat: now / 1000 + 300 });
  const one = auth.selectSnapshot(
    [['auth', JSON.stringify({ access_token: first, refresh_token: 'r1', device_id: 'd1' })]],
    { platform: 'pikpak', now }
  );
  const two = auth.selectSnapshot(
    [['auth', JSON.stringify({ access_token: second, refresh_token: 'r2', device_id: 'd1' })]],
    { platform: 'pikpak', now: now + 300_000 }
  );
  assert.equal(one.snapshot.sessionId, two.snapshot.sessionId);
});

test('accepts only the matching official token-sync origin', () => {
  assert.ok(auth);
  assert.equal(auth.isAllowedSyncSender('xunlei', 'https://pan.xunlei.com/'), true);
  assert.equal(auth.isAllowedSyncSender('xunlei', 'https://mypikpak.com/'), false);
  assert.equal(auth.isAllowedSyncSender('pikpak', 'https://mypikpak.com/drive'), true);
  assert.equal(auth.isAllowedSyncSender('pikpak', 'https://evil.example/'), false);
  assert.equal(auth.isAllowedSyncSender('pikpak', 'http://mypikpak.com/'), false);
});
