# Code 3 Request Context Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复迅雷“请求参数缺失 code=3”和 PikPak“请求参数错误 code=3”，同时保持 access/refresh 凭据配对的原子性。

**Architecture:** 凭据候选仍以单个网页登录存储对象为边界；浏览器安装级、非账号级的设备上下文可从同源 localStorage 的唯一直接键补入候选。平台 API 在发请求前验证设备上下文，迅雷发送官网 SDK 的完整静态协议头，PikPak 容量检查使用当前兼容的 `.com` 端点。

**Tech Stack:** Edge Manifest V3、原生 JavaScript ES modules、Node.js `node:test`。

## Global Constraints

- 不恢复迅雷二维码或安卓客户端身份。
- access token 与 refresh token 不得跨凭据对象拼接。
- 只允许唯一的 `deviceid`、`_deviceid`、`device_id`、`device_sign`、`client_version` 作为同源辅助上下文。
- 不记录或展示完整 access、refresh、captcha token。
- 当前目录不是可识别 Git 工作树，不执行提交步骤。

---

### Task 1: 同源设备上下文合并

**Files:**
- Modify: `tests/auth-session.test.js`
- Modify: `lib/auth-session.js`

**Interfaces:**
- Consumes: `NSAuthSession.selectSnapshot(entries, { platform, now })`
- Produces: 快照字段 `deviceId`、`deviceSign`、`clientVersion`，以及缺失/冲突诊断。

- [ ] **Step 1: Write the failing tests**

```js
test('attaches a unique direct device id to a separate credentials object', () => {
  const access = jwt({ sub: 'u1', client_id: 'web', exp: now / 1000 + 600 });
  const result = NSAuthSession.selectSnapshot([
    ['credentials_web', JSON.stringify({ access_token: access, refresh_token: 'r1' })],
    ['_deviceid', 'device-1'],
  ], { platform: 'pikpak', now });
  assert.equal(result.snapshot.deviceId, 'device-1');
});

test('rejects conflicting direct device ids instead of guessing', () => {
  const result = NSAuthSession.selectSnapshot(entriesWithTwoDeviceIds, { platform: 'pikpak', now });
  assert.equal(result.reason, 'ambiguous_device_context');
});
```

- [ ] **Step 2: Run tests to verify RED**

Run: `node --test tests/auth-session.test.js`

Expected: the first test reports an empty `deviceId`; the second does not return `ambiguous_device_context`.

- [ ] **Step 3: Implement the minimal merge rule**

Add field aliases for `_deviceid` and `client_version`. Collect direct auxiliary fields separately, require each auxiliary field to have zero or one unique value, and copy only missing auxiliary values into each credential group before ranking. If device IDs conflict, return `ambiguous_device_context`. If only `deviceSign` exists and has `prefix.<32 chars>...` form, derive its 32-character device ID.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test tests/auth-session.test.js`

Expected: all auth-session tests pass.

### Task 2: 迅雷官网请求上下文

**Files:**
- Modify: `tests/xunlei-auth.test.js`
- Modify: `api/xunlei.js`

**Interfaces:**
- Consumes: `state.auth.deviceId`, `deviceSign`, `clientVersion`
- Produces: complete Xunlei web request headers and `missing_device_context` errors.

- [ ] **Step 1: Write the failing tests**

```js
test('sends the complete Xunlei web SDK request context', async () => {
  await api.checkLogin();
  assert.equal(request.headers['X-Client-Version'], '1.92.68');
  assert.equal(request.headers['X-SDK-Version'], '5.2.4');
  assert.equal(request.headers['X-Protocol-Version'], '301');
  assert.equal(request.headers.Accept, 'application/json;charset=UTF-8');
  assert.equal(request.headers['X-Device-Sign'], snapshot.deviceSign);
});

test('does not call Xunlei API without a device id', async () => {
  const result = await api.checkLogin();
  assert.equal(result.reason, 'missing_device_context');
  assert.equal(requests.length, 0);
});
```

- [ ] **Step 2: Run tests to verify RED**

Run: `node --test tests/xunlei-auth.test.js`

Expected: required headers are absent and the missing-device case performs a request.

- [ ] **Step 3: Implement the minimal header and validation fix**

Use captured `clientVersion` or fallback `1.92.68`; add `Accept`, `X-Client-Version`, `X-SDK-Version: 5.2.4`, `X-Protocol-Version: 301`, optional `X-Device-Sign`, and require `deviceId` before any drive API call. Keep the web client ID and bounded retry behavior unchanged.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test tests/xunlei-auth.test.js`

Expected: all Xunlei tests pass.

### Task 3: PikPak health-check compatibility

**Files:**
- Modify: `tests/pikpak-auth.test.js`
- Modify: `api/pikpak.js`

**Interfaces:**
- Consumes: the merged `state.auth.deviceId`
- Produces: `.com/drive/v1/about` login check and `missing_device_context` errors.

- [ ] **Step 1: Write the failing tests**

```js
test('checks PikPak quota on the compatible com endpoint', async () => {
  await api.checkLogin();
  assert.equal(requests[0].url, 'https://api-drive.mypikpak.com/drive/v1/about');
});

test('does not call PikPak API without a device id', async () => {
  const result = await api.checkLogin();
  assert.equal(result.reason, 'missing_device_context');
  assert.equal(requests.length, 0);
});
```

- [ ] **Step 2: Run tests to verify RED**

Run: `node --test tests/pikpak-auth.test.js`

Expected: current URL uses `.net` and missing device context reaches fetch.

- [ ] **Step 3: Implement the minimal endpoint and validation fix**

Add `ABOUT_BASE = 'https://api-drive.mypikpak.com'`, allow `api()` to receive an explicit base URL, use it only in `checkLogin`, and require `deviceId` before drive API requests. Keep refresh and captcha hosts unchanged.

- [ ] **Step 4: Run tests to verify GREEN**

Run: `node --test tests/pikpak-auth.test.js`

Expected: all PikPak tests pass.

### Task 4: Version, documentation, and full verification

**Files:**
- Modify: `manifest.json`
- Modify: `README.md`
- Test: `tests/manifest.test.js`

**Interfaces:**
- Produces: extension version `0.3.3` and user-facing recovery instructions.

- [ ] **Step 1: Add the failing version assertion**

Change the manifest test expectation from `0.3.2` to `0.3.3`, then run `node --test tests/manifest.test.js`; expect a version mismatch failure.

- [ ] **Step 2: Update production metadata and documentation**

Set `manifest.json` version to `0.3.3`. Document separate device-context synchronization, the `missing_device_context` recovery action, and the requirement to clear extension auth once after upgrading.

- [ ] **Step 3: Run complete verification**

Run: `npm test`

Run: `node --check lib/auth-session.js && node --check content/token-sync.js && node --check background.js && node --check api/xunlei.js && node --check api/pikpak.js && node --check options/options.js`

Expected: all tests pass, all syntax checks exit zero, and no complete credential appears in logs or error messages.
