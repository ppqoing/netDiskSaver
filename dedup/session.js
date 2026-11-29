import { dedupOwner } from '../api/pikpak.js';

// 只有可归属且含完整设备上下文的官方同步凭据才能执行去重。
export function getMissingAuthFields(auth) {
  const missing = ['accessToken', 'deviceId'].filter(key => !auth?.[key]);
  if (!Number.isFinite(Number(auth?.accessExpiresAt))) missing.push('accessExpiresAt');
  if (!dedupOwner({ auth })) missing.push('userId');
  return missing;
}
