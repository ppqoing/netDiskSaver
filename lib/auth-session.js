(function (root) {
  'use strict';

  const FIELD_MAP = Object.freeze({
    access_token: 'accessToken',
    accesstoken: 'accessToken',
    refresh_token: 'refreshToken',
    refreshtoken: 'refreshToken',
    sub: 'userId',
    user_id: 'userId',
    userid: 'userId',
    client_id: 'clientId',
    clientid: 'clientId',
    device_id: 'deviceId',
    deviceid: 'deviceId',
    _deviceid: 'deviceId',
    device_sign: 'deviceSign',
    devicesign: 'deviceSign',
    client_version: 'clientVersion',
    clientversion: 'clientVersion',
    captcha_token: 'captchaToken',
    captchatoken: 'captchaToken',
    'x-captcha-token': 'captchaToken',
  });
  const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
  const ALLOWED_ORIGINS = Object.freeze({
    xunlei: 'https://pan.xunlei.com',
    pikpak: 'https://mypikpak.com',
  });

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
    return {
      sourceKey,
      accessToken: [],
      refreshToken: [],
      userId: [],
      clientId: [],
      deviceId: [],
      deviceSign: [],
      clientVersion: [],
      captchaToken: [],
    };
  }

  function add(group, field, value) {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (typeof item === 'string' && item && !group[field].includes(item)) group[field].push(item);
    }
  }

  function collect(value, group, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 6) return;
    for (const [key, child] of Object.entries(value)) {
      const field = FIELD_MAP[key.toLowerCase()];
      if (field) add(group, field, child);
      if (typeof child === 'string' && child.startsWith('ck0.')) add(group, 'captchaToken', child);
      if (child && typeof child === 'object') collect(child, group, depth + 1);
      if (typeof child === 'string' && /^[\[{]/.test(child.trim())) {
        try {
          collect(JSON.parse(child), group, depth + 1);
        } catch {
          // 不是嵌套 JSON，按普通字符串处理。
        }
      }
    }
  }

  function deriveDeviceId(deviceSign) {
    const value = String(deviceSign || '');
    const dot = value.indexOf('.');
    if (dot < 0) return '';
    const deviceId = value.substring(dot + 1, dot + 33);
    return deviceId.length === 32 ? deviceId : '';
  }

  function derivePikPakDeviceId(value) {
    const tail = String(value || '').split('.').pop() || '';
    return tail.substring(0, 32);
  }

  function supplementDeviceContext(groups, direct) {
    const fields = ['deviceId', 'deviceSign', 'clientVersion'];
    const conflictingFields = fields.filter((field) => direct[field].length > 1);
    if (conflictingFields.length) {
      return {
        ok: false,
        reason: 'ambiguous_device_context',
        message: '检测到多个网页设备上下文，无法安全选择',
        diagnostics: { fields: conflictingFields },
      };
    }

    for (const group of groups) {
      for (const field of fields) {
        if (!group[field].length && direct[field].length === 1) add(group, field, direct[field][0]);
      }
      if (!group.deviceId.length && group.deviceSign.length === 1) {
        add(group, 'deviceId', deriveDeviceId(group.deviceSign[0]));
      }
    }
    return { ok: true };
  }

  function supplementCaptchaContext(groups, captchaByClient) {
    for (const group of groups) {
      const clientIds = new Set(group.clientId);
      for (const accessToken of group.accessToken) {
        const claims = decodeJwt(accessToken);
        const clientId = claims && (claims.client_id || claims.azp);
        if (clientId) clientIds.add(String(clientId));
      }
      if (clientIds.size !== 1) continue;
      const tokens = captchaByClient.get([...clientIds][0]);
      if (tokens && tokens.size === 1) add(group, 'captchaToken', [...tokens][0]);
    }
  }

  function makeCandidates(group, platform, now) {
    const validAccessTokens = group.accessToken
      .map((token) => ({ token, claims: decodeJwt(token) }))
      .filter((item) => item.claims && Number(item.claims.exp || 0) * 1000 > now - 60_000);
    const refreshTokens = group.refreshToken.length ? group.refreshToken : [''];
    const candidates = [];

    for (const item of validAccessTokens) {
      for (const refreshToken of refreshTokens) {
        const userId = String(item.claims.sub || group.userId[0] || '');
        const clientId = String(item.claims.client_id || item.claims.azp || group.clientId[0] || '');
        const deviceId = group.deviceId[0] || '';
        const sourceKey = group.sourceKey;
        const snapshot = {
          schemaVersion: 2,
          platform,
          accessToken: item.token,
          refreshToken,
          userId,
          clientId,
          deviceId,
          deviceSign: group.deviceSign[0] || '',
          clientVersion: group.clientVersion[0] || '',
          captchaToken: group.captchaToken[0] || '',
          accessIssuedAt: Number(item.claims.iat || 0) * 1000,
          accessExpiresAt: Number(item.claims.exp || 0) * 1000,
          sourceKey,
          capturedAt: now,
          sessionId: [platform, userId, clientId, deviceId, sourceKey].join(':'),
        };
        const score =
          100 +
          (refreshToken ? 30 : 0) +
          (userId ? 10 : 0) +
          (clientId ? 8 : 0) +
          (deviceId ? 4 : 0) +
          (snapshot.captchaToken ? 2 : 0);
        candidates.push({ snapshot, score });
      }
    }
    return candidates;
  }

  function selectSnapshot(entries, { platform, now = Date.now() }) {
    const direct = emptyGroup('direct');
    const groups = [];
    const captchaByClient = new Map();

    for (const entry of entries || []) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const [key, raw] = entry;
      const normalizedKey = String(key).toLowerCase();
      const directField = FIELD_MAP[normalizedKey];
      if (normalizedKey === 'deviceid' || normalizedKey === '_deviceid') {
        if (platform === 'xunlei') {
          add(direct, 'deviceSign', raw);
          add(direct, 'deviceId', deriveDeviceId(raw));
        } else {
          add(direct, 'deviceId', derivePikPakDeviceId(raw));
        }
      } else if (directField) {
        add(direct, directField, raw);
      }
      if (typeof raw !== 'string' || !/^[\[{]/.test(raw.trim())) continue;
      try {
        const parsed = JSON.parse(raw);
        const captchaKey = String(key).match(/^captcha_(.+)$/i);
        if (captchaKey) {
          const expiresAt = Date.parse(parsed.expires_at || parsed.expiresAt || '');
          const token = String(parsed.token || parsed.captcha_token || '');
          if (token && Number.isFinite(expiresAt) && expiresAt > now) {
            const clientId = captchaKey[1];
            if (!captchaByClient.has(clientId)) captchaByClient.set(clientId, new Set());
            captchaByClient.get(clientId).add(token);
          }
          continue;
        }
        const group = emptyGroup(String(key));
        collect(parsed, group);
        groups.push(group);
      } catch {
        // 与鉴权无关的普通 localStorage 内容。
      }
    }

    if (direct.accessToken.length || direct.refreshToken.length) groups.push(direct);
    const deviceContext = supplementDeviceContext(groups, direct);
    if (!deviceContext.ok) return deviceContext;
    supplementCaptchaContext(groups, captchaByClient);
    const ranked = groups
      .flatMap((group) => makeCandidates(group, platform, now))
      .sort(
        (a, b) =>
          b.score - a.score ||
          b.snapshot.accessExpiresAt - a.snapshot.accessExpiresAt ||
          b.snapshot.accessIssuedAt - a.snapshot.accessIssuedAt
      );

    if (!ranked.length) {
      return {
        ok: false,
        reason: 'missing_snapshot',
        message: '未找到有效网页登录态',
        diagnostics: {},
      };
    }

    const best = ranked[0];
    const conflict = ranked.slice(1).find(
      (item) =>
        item.score === best.score &&
        item.snapshot.accessExpiresAt === best.snapshot.accessExpiresAt &&
        item.snapshot.accessIssuedAt === best.snapshot.accessIssuedAt &&
        (item.snapshot.accessToken !== best.snapshot.accessToken ||
          item.snapshot.refreshToken !== best.snapshot.refreshToken)
    );
    if (conflict) {
      return {
        ok: false,
        reason: 'ambiguous_snapshot',
        message: '检测到多个网页登录态，无法安全选择',
        diagnostics: { candidates: ranked.length },
      };
    }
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
    try {
      return new URL(url).origin === ALLOWED_ORIGINS[platform];
    } catch {
      return false;
    }
  }

  function redactSecrets(value) {
    return String(value || '')
      .replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[凭证已隐藏]')
      .replace(/ck0\.[A-Za-z0-9._~+\/-]+/g, '[凭证已隐藏]')
      .replace(/((?:access|refresh|captcha)[_-]?token\s*[=:]\s*)[^\s,;}]+/gi, '$1[凭证已隐藏]');
  }

  root.NSAuthSession = Object.freeze({
    decodeJwt,
    selectSnapshot,
    mergeSnapshot,
    isAllowedSyncSender,
    redactSecrets,
  });
})(globalThis);
