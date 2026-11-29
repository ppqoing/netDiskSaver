import { clearAuth, createDedupClient, dedupOwner } from '../api/pikpak.js';
import { getMissingAuthFields } from './session.js';
import { classifyRetry } from './core/retry-policy.js';
import { openDedupDatabase } from './storage/db.js';
import { createDedupRepository } from './storage/dedup-repository.js';
import { createDiagnosticLogRepository } from './storage/diagnostic-log-repository.js';
import { createDiagnosticLogger } from './diagnostics/diagnostic-logger.js';
import { processNextScanPage, startNewScan } from './tasks/scan-task.js';
import { processNextTrashBatch, createTrashJobFromSelection } from './tasks/trash-task.js';
import { createMessageRouter, toPublicError } from './background/message-router.js';
import { createTaskRunner } from './background/task-runner.js';

export const DEDUP_ALARM_PREFIX = 'pikpak-job:';
const SETTINGS = 'pikpakDashboardState'; // 扫描指针归属于一个账号代际。
const PUBLIC = new Set(['GET_STATE', 'OPEN_LOGIN', 'CLEAR_AUTH', 'START_SCAN']);
const EDITS = new Set(['APPLY_SELECTION_STRATEGY','CLEAR_SELECTION','SET_FILE_SELECTION','START_SCAN','CLEAR_AUTH']);

// 根后台负责来源鉴权；这里不安装监听器，也不在创建时打开数据库。
export function createDedupService(browser) {
  let loading;
  let queue = Promise.resolve(); // 同一时刻只能修改一套勾选/确认状态。
  const load = () => loading ||= initialize(browser).catch(error => { loading = null; throw error; });
  const serialized = fn => {
    const pending = queue.then(async () => fn(await load()));
    queue = pending.catch(() => {});
    return pending;
  };
  return {
    route: message => serialized(s => s.route(message)).catch(toPublicError),
    handleAlarm: alarm => !alarm?.name?.startsWith(DEDUP_ALARM_PREFIX)
      ? Promise.resolve({ state: 'ignored' }) : load().then(s => s.runner.handleAlarm(alarm)),
    recover: () => serialized(s => s.recover(false)),
    authChanged: () => serialized(s => s.recover(true)),
  };
}

// 后台唤醒时以持久化扫描的账号为准，不能用当前新账号替代旧任务凭据。
async function initialize(browser) {
  const db = await openDedupDatabase();
  const repo = createDedupRepository(db);
  const diagnostics = createDiagnosticLogger({ repository: createDiagnosticLogRepository(db),
    downloads: browser.downloads, getVersion: () => browser.runtime.getManifest().version });
  const readState = async () => (await browser.storage.local.get('pikpak')).pikpak || {};
  const ownerOf = state => getMissingAuthFields(state.auth).length ? '' : dedupOwner(state);
  const currentOwner = async () => ownerOf(await readState());
  const readSettings = async () => (await browser.storage.local.get(SETTINGS))[SETTINGS] || {};
  const mismatch = () => Object.assign(new Error('账号或扫描已变更，请重新扫描'), { kind: 'auth', code: 'account-changed' });
  let ticket; // 仅对当前勾选有效；后台休眠要求重新预览。
  let view; // 不透明视图票仅在本次后台生命周期和当前账号内有效。
  async function boundClient(scanId) {
    const scan = await repo.getScan(scanId);
    if (!scan?.owner || scan.owner !== await currentOwner()) throw mismatch();
    return createDedupClient(browser, scan.owner);
  }
  const runner = createTaskRunner({
    repo, alarms: browser.alarms, diagnostics, classifyRetry,
    processNextScanPage: async args => processNextScanPage({ ...args, client: await boundClient(args.scanId) }),
    processNextTrashBatch: async args => {
      const job = await repo.getJob(args.jobId);
      return processNextTrashBatch({ ...args, client: await boundClient(job?.scanId) });
    },
  });

  // 先取消无法验证的任务，包含 paused-auth；之后才允许恢复同账号任务。
  async function recover(resumeAuth) {
    const owner = await currentOwner();
    for (const job of await repo.listResumableJobs()) {
      const scan = await repo.getScan(job.scanId);
      if (!owner || scan?.owner !== owner) await runner.cancel(job.id);
    }
    if (resumeAuth && owner) await runner.resumePausedAuth();
    await runner.recover();
  }

  async function route(message) {
    const owner = await currentOwner();
    const state = await readSettings();
    const type = message?.type;
    if (['START_SCAN', 'CLEAR_AUTH'].includes(type) &&
        (!owner || view?.owner !== owner || view.id !== message.accountView)) throw mismatch();
    const active = Boolean(owner && owner === state.owner);
    const settings = {
      get: async () => active ? state : { sortDirection: 'asc' },
      set: patch => browser.storage.local.set({ [SETTINGS]: { ...(active ? state : {}), owner, ...patch } }),
    };
    if (EDITS.has(type)) ticket = null;
    if (type === 'START_SCAN' && !owner) throw mismatch();
    if (!PUBLIC.has(type)) {
      if (['TOKEN_SYNC','TOKEN_SYNC_ISSUE'].includes(type)) return { ok: false, code: 'unknown-message' };
      if (!active || (message.scanId !== state.activeScanId && !(type === 'EXPORT_DIAGNOSTIC_LOGS' && !message.scanId))) throw mismatch();
      if (message.jobId && message.jobId !== state.activeJobId) throw mismatch();
    }
    if (type === 'GET_STATE') {
      // 页面携带的旧指针绝不能用于查询前一账号记录。
      message = { type };
      await recover(false);
    }
    if (type === 'START_TRASH') {
      if (!ticket || ticket.owner !== owner || ticket.scanId !== message.scanId || ticket.id !== message.confirmationId) {
        return { ok: false, code: 'confirmation-required', message: '请重新预览并确认本次回收' };
      }
      ticket = null;
    }
    const router = createMessageRouter({
      repo, runner: { ...runner, recover: async () => {} }, settings, diagnostics,
      authStore: { get: async () => (await readState()).auth, clear: () => clearAuth('user_cleared', browser, owner) },
      startNewScan: args => startNewScan({ ...args, owner }), createTrashJobFromSelection,
      openLogin: () => browser.tabs.create({ url: 'https://mypikpak.com/' }),
    });
    const result = await router.route(message);
    if (type === 'CLEAR_AUTH') { await recover(false); return result; }
    if (owner !== await currentOwner()) throw mismatch();
    if (type === 'GET_STATE') {
      if (view?.owner !== owner) view = { id: crypto.randomUUID(), owner };
      result.accountView = view.id;
    }
    if (type === 'GET_STATE' && state.activeScanId && !active) result.accountChanged = true;
    if (type === 'GET_DELETE_PREVIEW' && result.selectedCount > 0) {
      if (ticket?.owner !== owner || ticket.scanId !== message.scanId) ticket = { owner, scanId: message.scanId, id: crypto.randomUUID() };
      result.confirmationId = ticket.id;
    }
    return result;
  }
  return { runner, route, recover };
}
