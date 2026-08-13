# Web Auth Session Consistency Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make fresh Xunlei and PikPak web logins produce one internally consistent auth snapshot, keep every API request on that snapshot's client identity, and surface bounded, actionable authentication errors without restoring QR login.

**Architecture:** A browser-safe pure helper selects and merges versioned auth snapshots. The content script sends exactly one snapshot from a verified official origin; background validates the sender and delegates persistence to the platform API. Xunlei becomes web-only and stops eager Android captcha initialization; PikPak refreshes only with the selected snapshot and persists refresh-token rotation.

**Tech Stack:** Edge/Chromium Manifest V3, JavaScript ES modules and classic content scripts, `chrome.storage.local`, `chrome.runtime` messaging, Fetch API, Node.js 22 built-in `node:test`.

## Global Constraints

- Keep Xunlei QR/device-code login deleted.
- Never collect usernames or passwords.
- Never log or render complete access, refresh, captcha tokens, cookies, or client secrets.
- Only accept Xunlei snapshots from `https://pan.xunlei.com` and PikPak snapshots from `https://mypikpak.com`.
- Do not change Baidu, Quark, link parsing, panel behavior, or local-file behavior.
- Each request may refresh an access token once and retry a changed captcha token once; no unbounded recursion.
- The current workspace is not recognized as a valid Git repository. Do not initialize or repair Git metadata; record test checkpoints instead of committing.

---

### Task 1: Auth snapshot selection and merge helper

**Files:**
- Create: `package.json`
- Create: `lib/auth-session.js`
- Create: `tests/auth-session.test.js`

**Interfaces:**
- Consumes: `Array<[string, string]>` copied from one page's `localStorage`.
- Produces: `globalThis.NSAuthSession.decodeJwt(token)`, `selectSnapshot(entries, options)`, `mergeSnapshot(current, incoming)`, and `isAllowedSyncSender(platform, url)`.
- `selectSnapshot` returns `{ ok: true, snapshot }` or `{ ok: false, reason, message, diagnostics }`.

- [ ] **Step 1: Add the zero-dependency test command**

Create `package.json`:

```json
{
  "name": "netdisk-saver",
  "private": true,
  "type": "module",
  "scripts": {
    "test": "node --test tests/*.test.js"
  }
}
```

- [ ] **Step 2: Write failing snapshot-selection tests**

The test file must generate unsigned JWT-shaped fixtures and cover these exact cases:

```js
import test from 'node:test';
import assert from 'node:assert/strict';
await import('../lib/auth-session.js');

const auth = globalThis.NSAuthSession;
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const jwt = (claims) => `${b64({ alg: 'none' })}.${b64(claims)}.signature`;
const now = 1_800_000_000_000;

test('keeps access and refresh tokens inside one top-level storage item', () => {
  const a = jwt({ sub: 'u1', exp: now / 1000 + 600, iat: now / 1000, client_id: 'web' });
  const result = auth.selectSnapshot([
    ['old-sdk', JSON.stringify({ access_token: jwt({ sub: 'u1', exp: now / 1000 - 10 }), refresh_token: 'old-r' })],
    ['auth', JSON.stringify({ access_token: a, refresh_token: 'new-r', device_id: 'd1' })],
  ], { platform: 'pikpak', now });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.accessToken, a);
  assert.equal(result.snapshot.refreshToken, 'new-r');
  assert.equal(result.snapshot.deviceId, 'd1');
});

test('never combines nested tokens from different top-level items', () => {
  const a = jwt({ sub: 'u1', exp: now / 1000 + 600 });
  const result = auth.selectSnapshot([
    ['access-only', JSON.stringify({ access_token: a })],
    ['refresh-only', JSON.stringify({ refresh_token: 'wrong-r' })],
  ], { platform: 'xunlei', now });
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.refreshToken, '');
});

test('reports ambiguity instead of guessing between equal token pairs', () => {
  const a = jwt({ sub: 'u1', exp: now / 1000 + 600, iat: now / 1000 });
  const result = auth.selectSnapshot([
    ['one', JSON.stringify({ access_token: a, refresh_token: 'r1' })],
    ['two', JSON.stringify({ access_token: a, refresh_token: 'r2' })],
  ], { platform: 'pikpak', now });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'ambiguous_snapshot');
});

test('does not overwrite a refresh token with an empty same-session field', () => {
  const current = { sessionId: 's1', accessToken: 'a1', refreshToken: 'r1', captchaToken: 'c1', accessIssuedAt: 10 };
  const merged = auth.mergeSnapshot(current, { sessionId: 's1', accessToken: 'a1', refreshToken: '', captchaToken: '', capturedAt: 20 });
  assert.equal(merged.refreshToken, 'r1');
  assert.equal(merged.captchaToken, 'c1');
});

test('clears stale captcha when a same-session access token changes', () => {
  const current = { sessionId: 's1', accessToken: 'a1', refreshToken: 'r1', captchaToken: 'c1' };
  const merged = auth.mergeSnapshot(current, { sessionId: 's1', accessToken: 'a2', refreshToken: 'r2', captchaToken: '' });
  assert.equal(merged.captchaToken, '');
});
```

Also test direct top-level token keys, newest non-expired JWT selection, stable `sessionId`, and exact official-origin validation.

- [ ] **Step 3: Run the test and confirm the helper is missing**

Run: `npm test`

Expected: FAIL because `lib/auth-session.js` does not exist or `NSAuthSession` is undefined.

- [ ] **Step 4: Implement the minimal pure helper**

Implement `lib/auth-session.js` as a classic-script-compatible IIFE. It must:

```js
(function (root) {
  'use strict';

  const FIELD_MAP = Object.freeze({
    access_token: 'accessToken', accesstoken: 'accessToken',
    refresh_token: 'refreshToken', refreshtoken: 'refreshToken',
    sub: 'userId', user_id: 'userId', userid: 'userId',
    client_id: 'clientId', clientid: 'clientId',
    device_id: 'deviceId', deviceid: 'deviceId',
    device_sign: 'deviceSign', devicesign: 'deviceSign',
    captcha_token: 'captchaToken', captchatoken: 'captchaToken',
    'x-captcha-token': 'captchaToken',
  });

  const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

  function decodeJwt(token) {
    if (!JWT_RE.test(String(token || ''))) return null;
    try {
      const encoded = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = encoded + '='.repeat((4 - (encoded.length % 4)) % 4);
      return JSON.parse(atob(padded));
    } catch {
      return null;
    }
  }

  function emptyGroup(sourceKey) {
    return { sourceKey, accessToken: [], refreshToken: [], userId: [], clientId: [], deviceId: [], deviceSign: [], captchaToken: [] };
  }

  function add(group, field, value) {
    if (typeof value === 'string' && value && !group[field].includes(value)) group[field].push(value);
  }

  function collect(value, group, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 6) return;
    for (const [key, child] of Object.entries(value)) {
      const field = FIELD_MAP[key.toLowerCase()];
      if (field) add(group, field, child);
      if (typeof child === 'string' && child.startsWith('ck0.')) add(group, 'captchaToken', child);
      if (child && typeof child === 'object') collect(child, group, depth + 1);
      if (typeof child === 'string' && /^[\[{]/.test(child.trim())) {
        try { collect(JSON.parse(child), group, depth + 1); } catch { /* not nested JSON */ }
      }
    }
  }

  function makeCandidates(group, platform, now) {
    const valid = group.accessToken
      .map((token) => ({ token, claims: decodeJwt(token) }))
      .filter((item) => item.claims && Number(item.claims.exp || 0) * 1000 > now - 60_000);
    const refreshes = group.refreshToken.length ? group.refreshToken : [''];
    const candidates = [];
    for (const item of valid) {
      for (const refreshToken of refreshes) {
        const userId = String(item.claims.sub || group.userId[0] || '');
        const clientId = String(item.claims.client_id || item.claims.azp || group.clientId[0] || '');
        const deviceId = group.deviceId[0] || '';
        const sourceKey = group.sourceKey;
        const snapshot = {
          schemaVersion: 2, platform, accessToken: item.token, refreshToken,
          userId, clientId, deviceId, deviceSign: group.deviceSign[0] || '',
          captchaToken: group.captchaToken[0] || '',
          accessIssuedAt: Number(item.claims.iat || 0) * 1000,
          accessExpiresAt: Number(item.claims.exp || 0) * 1000,
          sourceKey, capturedAt: now,
          sessionId: [platform, userId, clientId, deviceId, sourceKey].join(':'),
        };
        const score = 100 + (refreshToken ? 30 : 0) + (userId ? 10 : 0) +
          (clientId ? 8 : 0) + (deviceId ? 4 : 0) + (snapshot.captchaToken ? 2 : 0);
        candidates.push({ snapshot, score });
      }
    }
    return candidates;
  }

  function selectSnapshot(entries, { platform, now = Date.now() }) {
    const direct = emptyGroup('direct');
    const groups = [];
    for (const [key, raw] of entries) {
      const directField = FIELD_MAP[String(key).toLowerCase()];
      if (directField) add(direct, directField, raw);
      if (typeof raw !== 'string' || !/^[\[{]/.test(raw.trim())) continue;
      try {
        const group = emptyGroup(String(key));
        collect(JSON.parse(raw), group);
        groups.push(group);
      } catch { /* ignore unrelated storage */ }
    }
    if (direct.accessToken.length || direct.refreshToken.length) groups.push(direct);
    const ranked = groups.flatMap((group) => makeCandidates(group, platform, now))
      .sort((a, b) => b.score - a.score || b.snapshot.accessExpiresAt - a.snapshot.accessExpiresAt || b.snapshot.accessIssuedAt - a.snapshot.accessIssuedAt);
    if (!ranked.length) return { ok: false, reason: 'missing_snapshot', message: '未找到有效网页登录态', diagnostics: {} };
    const best = ranked[0];
    const conflict = ranked.slice(1).find((item) => item.score === best.score &&
      item.snapshot.accessExpiresAt === best.snapshot.accessExpiresAt &&
      item.snapshot.accessIssuedAt === best.snapshot.accessIssuedAt &&
      (item.snapshot.accessToken !== best.snapshot.accessToken || item.snapshot.refreshToken !== best.snapshot.refreshToken));
    if (conflict) return { ok: false, reason: 'ambiguous_snapshot', message: '检测到多个网页登录态，无法安全选择', diagnostics: { candidates: ranked.length } };
    return { ok: true, snapshot: best.snapshot };
  }

  function mergeSnapshot(current, incoming) {
    if (!current || current.sessionId !== incoming.sessionId) return { ...incoming };
    const accessChanged = Boolean(incoming.accessToken && current.accessToken !== incoming.accessToken);
    const merged = { ...current };
    for (const [key, value] of Object.entries(incoming)) {
      if (value !== '' && value !== undefined && value !== null) merged[key] = value;
    }
    if (accessChanged && !incoming.captchaToken) merged.captchaToken = '';
    return merged;
  }

  function isAllowedSyncSender(platform, url) {
    const allowed = { xunlei: 'https://pan.xunlei.com', pikpak: 'https://mypikpak.com' };
    try { return new URL(url).origin === allowed[platform]; } catch { return false; }
  }

  root.NSAuthSession = Object.freeze({ decodeJwt, selectSnapshot, mergeSnapshot, isAllowedSyncSender });
})(globalThis);
```

Create one candidate group per parsed top-level JSON item plus one `direct` group for exact top-level field keys. Generate candidates for distinct access/refresh pairs inside a group so equal competing pairs become ambiguous. Rank valid JWTs by completeness, then `exp`, then `iat`. Build `sessionId` from `platform`, `userId`, `clientId`, `deviceId`, and `sourceKey` only.

- [ ] **Step 5: Run snapshot tests**

Run: `npm test`

Expected: all Task 1 tests PASS.

- [ ] **Step 6: Record checkpoint**

Record the passing command and output in the task handoff. Do not run `git commit` because the workspace is not a valid repository.

### Task 2: Versioned content-to-background snapshot boundary

**Files:**
- Modify: `manifest.json`
- Modify: `content/token-sync.js`
- Modify: `background.js`
- Modify: `api/xunlei.js`
- Modify: `api/pikpak.js`
- Create: `tests/auth-sync.test.js`

**Interfaces:**
- Consumes: `NSAuthSession.selectSnapshot()` and runtime message `{ type: 'tokenSync', snapshot }`.
- Produces: `saveAuthSnapshot(snapshot)` and `clearAuth(reason)` exports on both token-based platform APIs.

- [ ] **Step 1: Write failing origin and merge-boundary tests**

Test these exact behaviors:

```js
test('accepts only the matching official token-sync origin', () => {
  assert.equal(auth.isAllowedSyncSender('xunlei', 'https://pan.xunlei.com/'), true);
  assert.equal(auth.isAllowedSyncSender('xunlei', 'https://mypikpak.com/'), false);
  assert.equal(auth.isAllowedSyncSender('pikpak', 'https://mypikpak.com/drive'), true);
  assert.equal(auth.isAllowedSyncSender('pikpak', 'https://evil.example/'), false);
});
```

Use mocked `chrome.storage.local` to verify each platform's `saveAuthSnapshot` atomically stores `auth`, and a changed access token clears an omitted captcha token.

- [ ] **Step 2: Run tests and confirm failure**

Run: `npm test`

Expected: FAIL because versioned sync and `saveAuthSnapshot` do not exist.

- [ ] **Step 3: Load the helper before token sync**

In the token-sync content-script entry, change the script order to:

```json
"js": ["lib/auth-session.js", "content/token-sync.js"]
```

Import `./lib/auth-session.js` near the top of `background.js` so the same origin validator is available in the service worker.

- [ ] **Step 4: Replace loose token extraction with snapshot selection**

`content/token-sync.js` must copy localStorage entries, call:

```js
const selected = NSAuthSession.selectSnapshot(entries, { platform: PLATFORM });
```

When `selected.ok`, send only:

```js
chrome.runtime.sendMessage({ type: 'tokenSync', snapshot: selected.snapshot });
```

Deduplicate with a private in-memory signature. Do not log token values. When selection is ambiguous, send `{ type: 'tokenSyncIssue', platform, issue: selected }` so the background can retain only the reason and diagnostics.

- [ ] **Step 5: Validate sender and schema in the background**

Change `route` to receive `sender`. For `tokenSync`, require:

```js
snapshot.schemaVersion === 2 &&
NSAuthSession.isAllowedSyncSender(snapshot.platform, sender && sender.url)
```

Reject any mismatch with `来源页面不可信，已拒绝同步登录态`. Delegate to `APIS[snapshot.platform].saveAuthSnapshot(snapshot)`. Add `tokenSyncIssue` handling that stores only reason/diagnostics under the matching platform state.

- [ ] **Step 6: Add platform snapshot persistence**

Both `api/xunlei.js` and `api/pikpak.js` export:

```js
export async function saveAuthSnapshot(snapshot) {
  const state = await loadState();
  const auth = NSAuthSession.mergeSnapshot(state.auth || null, snapshot);
  await chrome.storage.local.set({ [STORE_KEY]: { ...state, auth, lastAuthError: null } });
}

export async function clearAuth(reason = '') {
  const state = await loadState();
  await chrome.storage.local.set({ [STORE_KEY]: { ...state, auth: null, lastAuthError: reason } });
}
```

Clear module-level captcha caches when `sessionId` or access token changes. Remove the legacy `saveTokens` export after the new route is active.

- [ ] **Step 7: Run tests and syntax checks**

Run: `npm test`

Expected: all Task 1–2 tests PASS.

Run: `node --check background.js`, `node --check content/token-sync.js`, and `node -p "JSON.parse(require('fs').readFileSync('manifest.json','utf8')).version"` using a CommonJS-compatible invocation or equivalent JSON parser.

Expected: no syntax or JSON errors.

- [ ] **Step 8: Record checkpoint**

Record test output; do not commit in the invalid Git checkout.

### Task 3: Xunlei web-only request state machine

**Files:**
- Modify: `api/xunlei.js`
- Modify: `background.js`
- Create: `tests/xunlei-auth.test.js`
- Create: `tests/helpers/platform-mock.js`

**Interfaces:**
- Consumes: `state.auth` version-2 snapshot.
- Produces: bounded web-only `api()` behavior and structured login result reasons.

- [ ] **Step 1: Build reusable platform mocks and failing Xunlei tests**

The mock must provide in-memory `chrome.storage.local`, queued Fetch JSON responses, and request capture. Tests must assert:

```js
test('checks about without eager captcha init', async () => {
  const { api, requests } = await loadXunleiWithAuth(validXunleiSnapshot, [{ quota: { usage: '0' } }]);
  const result = await api.checkLogin();
  assert.equal(result.ok, true);
  assert.equal(requests[0].url.includes('/drive/v1/about'), true);
  assert.equal(requests.some((r) => r.url.includes('/shield/captcha/init')), false);
});

test('never emits Android client headers', async () => {
  const { api, requests } = await loadXunleiWithAuth(validXunleiSnapshot, [{ quota: { usage: '0' } }]);
  await api.checkLogin();
  assert.equal(requests[0].headers['X-Client-ID'], 'Xqp0kJBXWhwaTpB6');
  assert.equal(requests[0].headers['X-Client-Version'], undefined);
});

test('does not retry a rejected unchanged captcha token', async () => {
  const { api, requests } = await loadXunleiWithAuth(validXunleiSnapshot, [{ error_code: 9 }]);
  const result = await api.checkLogin();
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'needs_web_verification');
  assert.equal(requests.length, 1);
});
```

Also cover proactive access refresh, one refresh retry, rotated token persistence, unknown client rejection, and safe diagnostics.

- [ ] **Step 2: Run the Xunlei tests and confirm current behavior fails**

Run: `node --test tests/xunlei-auth.test.js`

Expected: FAIL because the current module eagerly calls Android captcha initialization and probes two header modes.

- [ ] **Step 3: Remove Android identity and eager captcha initialization**

Delete Android client constants, algorithms, `captchaSign`, `_captchaIsWeb`, `refreshCaptcha`, mode selection, and `clientMode`. Keep only the supported web client identity. Build headers from `state.auth`:

```js
const headers = {
  'X-Client-ID': auth.clientId || WEB_CLIENT_ID,
  'X-Device-ID': auth.deviceId || '',
  'X-Captcha-Token': auth.captchaToken || '',
  Authorization: `Bearer ${auth.accessToken}`,
};
```

Omit empty optional headers. Do not label results as “安卓头” or “网页头”.

- [ ] **Step 4: Implement bounded refresh and captcha handling**

Before a protected request, refresh once if `accessExpiresAt <= Date.now() + 60_000`. On service codes `4122`, `4121`, or `16`, refresh once if not already attempted. Persist returned rotated tokens into the existing snapshot while retaining its stable `sessionId`.

On code `9`, reload storage. Retry once only when the stored captcha token differs from the token used for the failed request and its `capturedAt` is newer. Otherwise throw a structured error with reason `needs_web_verification`.

On unknown nonempty client ID, throw `client_mismatch` before sending the refresh token.

- [ ] **Step 5: Simplify login checking**

`checkLogin()` must make one `/drive/v1/about` request and return:

```js
{ ok: true, name: `已用 ${used}GB` }
```

or:

```js
{ ok: false, reason, message, diagnostics }
```

Diagnostics may include `sessionId`, expiry, boolean field presence, and error code only.

- [ ] **Step 6: Run Xunlei and full tests**

Run: `node --test tests/xunlei-auth.test.js` then `npm test`.

Expected: all tests PASS and no request targets `/shield/captcha/init` from Xunlei.

- [ ] **Step 7: Record checkpoint**

Record test output; do not commit.

### Task 4: PikPak paired refresh and error separation

**Files:**
- Modify: `api/pikpak.js`
- Create: `tests/pikpak-auth.test.js`

**Interfaces:**
- Consumes: a selected PikPak web auth snapshot.
- Produces: one bounded refresh attempt, atomic refresh-token rotation, and distinct captcha/token errors.

- [ ] **Step 1: Write failing PikPak auth tests**

Cover these exact outcomes:

```js
test('valid access token does not refresh', async () => {
  const { api, requests } = await loadPikpakWithAuth(validPikpakSnapshot, [{ quota: { usage: '0' } }]);
  assert.equal((await api.checkLogin()).ok, true);
  assert.equal(requests.some((r) => r.url.includes('/v1/auth/token')), false);
});

test('persists rotated refresh token', async () => {
  const expired = { ...validPikpakSnapshot, accessExpiresAt: 1 };
  const { api, storage } = await loadPikpakWithAuth(expired, [
    { access_token: freshJwt, refresh_token: 'rotated-r', sub: 'u1' },
    { quota: { usage: '0' } },
  ]);
  assert.equal((await api.checkLogin()).ok, true);
  assert.equal(storage.pikpak.auth.refreshToken, 'rotated-r');
});

test('code 7 is not retried and becomes refresh_rejected', async () => {
  const expired = { ...validPikpakSnapshot, accessExpiresAt: 1 };
  const { api, requests } = await loadPikpakWithAuth(expired, [{ error_code: 7, error_description: 'rejected' }]);
  const result = await api.checkLogin();
  assert.equal(result.reason, 'refresh_rejected');
  assert.equal(requests.filter((r) => r.url.includes('/v1/auth/token')).length, 1);
});
```

Also test missing refresh token, unknown client ID, captcha code `9`, `4126`, and redaction.

- [ ] **Step 2: Run tests and confirm failure**

Run: `node --test tests/pikpak-auth.test.js`

Expected: FAIL because current state is not snapshot-based and captcha initialization errors are swallowed.

- [ ] **Step 3: Make access-token refresh snapshot-aware**

Use `state.auth`, proactively refresh near expiry, and use `auth.clientId || WEB_CLIENT_ID` only after verifying it matches the supported Web client. Preserve stable session metadata and atomically replace access/refresh values on success.

- [ ] **Step 4: Separate captcha and refresh failures**

Remove the swallowed eager captcha initialization. Send the synchronized captcha token with normal requests. On code `9`, initialize captcha once with the same Web client ID, device ID, user ID, current captcha token, client version, package name, and signature algorithm; retry the business request once if initialization returns a new token.

For refresh `code=7`, clear the rejected platform auth snapshot, retain only redacted diagnostics, and return `refresh_rejected`. For `4126`, return the existing expired-login meaning. Include `error`, `error_description`, first redacted detail, HTTP status, and numeric code in internal diagnostics without token values.

- [ ] **Step 5: Run PikPak and full tests**

Run: `node --test tests/pikpak-auth.test.js` then `npm test`.

Expected: all tests PASS; code 7 causes exactly one refresh request.

- [ ] **Step 6: Record checkpoint**

Record test output; do not commit.

### Task 5: Recovery controls, documentation, and integrated verification

**Files:**
- Modify: `background.js`
- Modify: `options/options.html`
- Modify: `options/options.js`
- Modify: `options/options.css`
- Modify: `manifest.json`
- Modify: `README.md`
- Create: `tests/background-route.test.js`

**Interfaces:**
- Consumes: structured platform errors and `clearAuth(platform)` messages.
- Produces: platform-scoped recovery UI and version `0.3.2`.

- [ ] **Step 1: Write failing route tests**

Verify that `clearAuth` accepts only `xunlei` or `pikpak`, calls only that API's `clearAuth('user_cleared')`, and never clears settings or another platform. Verify untrusted token-sync senders are rejected.

- [ ] **Step 2: Run route tests and confirm failure**

Run: `node --test tests/background-route.test.js`

Expected: FAIL because the clear-auth route does not exist.

- [ ] **Step 3: Add platform-scoped clear controls**

Add a small `清除扩展登录态` button beside Xunlei and PikPak. The click handler sends:

```js
{ type: 'clearAuth', platform: 'xunlei' }
```

or `pikpak`, then refreshes status. The background validates the platform allowlist and delegates to that API only. Do not touch cookies or page localStorage.

- [ ] **Step 4: Render structured recovery messages**

Keep the existing status element but map reasons to concise actions:

```js
const AUTH_HINTS = {
  missing_snapshot: '请打开官方网页并完成登录',
  ambiguous_snapshot: '检测到多个登录态，请退出其他账号或清理该站点数据后重新登录',
  access_expired: '登录已过期，请重新网页登录',
  refresh_rejected: '刷新凭证被拒绝，请重新网页登录',
  needs_web_verification: '请打开官方网页完成人机验证后重试',
  client_mismatch: '网页客户端版本与扩展不兼容，请更新扩展',
};
```

- [ ] **Step 5: Update version and documentation**

Bump `manifest.json` from `0.3.1` to `0.3.2`. Update README login behavior, troubleshooting, platform-scoped clearing, no-QR constraint, and token/captcha limitations. Do not claim real-account verification until it has been performed.

- [ ] **Step 6: Run all automated verification**

Run:

```text
npm test
node --check background.js
node --check content/token-sync.js
node --check options/options.js
node --check api/xunlei.js
node --check api/pikpak.js
```

Parse `manifest.json` and verify every referenced local script/resource exists. Search the workspace for `qrStart`, `qrPoll`, `扫码登录`, `安卓头`, and full-token logging patterns.

Expected: tests and syntax checks PASS; no QR routes or Android-header probe copy remain.

- [ ] **Step 7: Perform Edge manual acceptance**

Reload the unpacked extension, clear only the extension snapshots, log into each official website, refresh status, validate one share, and transfer one resource. Then exercise expired-token and captcha-verification paths. Inspect the service worker console for credential leakage.

Expected: both fresh logins show logged in; Xunlei does not fail before `/about` with captcha code 3; PikPak does not pair a fresh access token with an unrelated refresh token; failures are bounded and actionable.

- [ ] **Step 8: Record final checkpoint**

Record automated results and any manual-account checks separately. Do not claim manual acceptance if account access is unavailable, and do not commit in the invalid Git checkout.
