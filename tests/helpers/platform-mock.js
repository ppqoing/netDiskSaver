export const WEB_XUNLEI_CLIENT_ID = 'Xqp0kJBXWhwaTpB6';
export const WEB_PIKPAK_CLIENT_ID = 'YUMx5nI8ZU8Ap8pm';

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function makeJwt(claims) {
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.signature`;
}

export function makeSnapshot(platform, overrides = {}) {
  const clientId = platform === 'xunlei' ? WEB_XUNLEI_CLIENT_ID : WEB_PIKPAK_CLIENT_ID;
  const now = Date.now();
  const accessIssuedAt = overrides.accessIssuedAt ?? now - 60_000;
  const accessExpiresAt = overrides.accessExpiresAt ?? now + 3_600_000;
  const accessToken =
    overrides.accessToken ||
    makeJwt({ sub: 'user-1', client_id: clientId, iat: Math.floor(accessIssuedAt / 1000), exp: Math.floor(accessExpiresAt / 1000) });
  return {
    schemaVersion: 2,
    platform,
    accessToken,
    refreshToken: 'refresh-1',
    userId: 'user-1',
    clientId,
    deviceId: '0123456789abcdef0123456789abcdef',
    deviceSign: '',
    captchaToken: '',
    accessIssuedAt,
    accessExpiresAt,
    sourceKey: 'auth',
    capturedAt: now,
    sessionId: `${platform}:user-1:${clientId}:0123456789abcdef0123456789abcdef:auth`,
    ...overrides,
  };
}

export function installPlatformMock(platform, auth, responses = []) {
  const storage = { [platform]: { auth: structuredClone(auth) } };
  const requests = [];
  const queue = [...responses];

  globalThis.chrome = {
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
  globalThis.NSMD5 = (value) => `md5:${value}`;
  globalThis.fetch = async (url, options = {}) => {
    const response = queue.shift();
    if (response === undefined) throw new Error(`Unexpected fetch: ${url}`);
    requests.push({
      url: String(url),
      method: options.method || 'GET',
      headers: { ...(options.headers || {}) },
      body: options.body,
    });
    const descriptor = typeof response === 'function' ? await response(requests.at(-1), storage) : response;
    const status = descriptor && descriptor.status ? descriptor.status : 200;
    const body = descriptor && Object.hasOwn(descriptor, 'body') ? descriptor.body : descriptor;
    return {
      ok: status >= 200 && status < 300,
      status,
      async text() { return JSON.stringify(body || {}); }, // 目录核对会严格解析原始正文；与同一模拟响应的 json 保持一致。
      async json() {
        return structuredClone(body || {});
      },
    };
  };
  return { storage, requests };
}

export async function loadPlatformApi(platform, auth, responses = []) {
  const env = installPlatformMock(platform, auth, responses);
  const api = await import(`../../api/${platform}.js?test=${Date.now()}-${Math.random()}`);
  return { api, ...env };
}
