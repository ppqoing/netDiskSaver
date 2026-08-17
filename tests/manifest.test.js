import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(resolve(root, 'manifest.json'), 'utf8'));

test('manifest version is 1.0.0', () => {
  assert.equal(manifest.version, '1.0.0');
});

test('manifest supports Chrome 101 and newer', () => {
  assert.equal(manifest.minimum_chrome_version, '101');
});

test('every local manifest script and resource exists', async () => {
  const files = new Set([manifest.background.service_worker, manifest.options_page]);
  for (const entry of manifest.content_scripts || []) {
    for (const file of entry.js || []) files.add(file);
    for (const file of entry.css || []) files.add(file);
  }
  for (const entry of manifest.web_accessible_resources || []) {
    for (const file of entry.resources || []) files.add(file);
  }
  await Promise.all([...files].map((file) => access(resolve(root, file))));
});
