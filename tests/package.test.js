import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import {unpackRelease} from './helpers/unpack-release.js';
const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '..'); // 只打包当前根插件，不包含其他插件。
test('发布包白名单完整且拒绝覆盖已有包', { timeout: 60000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'netdisk-package-test-')); const archive = join(directory, 'release.zip'); const unpacked = join(directory, 'unpacked');
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  await exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/package.ps1'), '-DestinationPath', archive], { cwd: root });
  await assert.rejects(exec('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/package.ps1'), '-DestinationPath', archive], { cwd: root }));
  await unpackRelease(archive,unpacked);
  const manifest = JSON.parse(await readFile(join(unpacked, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.0.0');
  for(const file of ['api/xunlei.js','api/xunlei-page.js']) assert.ok((await readFile(join(unpacked,file))).length);
  assert.deepEqual((await readdir(unpacked)).sort(), ['api', 'background.js', 'batch', 'content', 'dedup', 'edge-tab-guard', 'lib', 'manifest.json', 'options', 'workbench']);
  assert.deepEqual((await readdir(join(unpacked, 'edge-tab-guard'))).sort(), ['confirm', 'guard.js', 'matching.js', 'page-prompt.js']);
  assert.deepEqual((await readdir(join(unpacked, 'edge-tab-guard/confirm'))).sort(), ['confirm.css', 'confirm.html', 'confirm.js']);
  for (const file of [manifest.background.service_worker, manifest.options_page, ...manifest.content_scripts.flatMap((entry) => entry.js), 'batch/manager.html', 'batch/manager.js', 'workbench/navigation.js', 'workbench/shell.js', 'dedup/service.js', 'dedup/dashboard/index.html', 'options/settings.html']) assert.ok((await readFile(join(unpacked, file))).length);
});
