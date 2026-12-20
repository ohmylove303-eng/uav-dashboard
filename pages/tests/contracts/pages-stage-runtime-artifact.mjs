import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const stageDir = path.join(repoRoot, '.pages-stage');
const localOverridePath = path.join(repoRoot, 'vworld.local.js');
const localCachePath = path.join(repoRoot, 'official-footprint-cache.json');
const runStage = () => execFileAsync(process.execPath, ['scripts/prepare-pages-stage.mjs'], {
  cwd: repoRoot,
  env: process.env
});

const exists = async (filePath) => {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
};

const createdCache = !await exists(localCachePath);
if (createdCache) await writeFile(localCachePath, '[1]', { flag: 'wx' });
let createdLocalOverride = false;
if (!await exists(localOverridePath)) {
  await writeFile(localOverridePath, 'window.__UAV_RUNTIME_CONFIG__.LOCAL_STAGE_OVERRIDE = true;\n', 'utf8');
  createdLocalOverride = true;
}

try {
  const { stdout } = await runStage();
  const manifest = JSON.parse(stdout);
  const stagedShim = await readFile(path.join(stageDir, 'vworld.local.js'), 'utf8');
  const stagedCache = JSON.parse(await readFile(path.join(stageDir, 'official-footprint-cache.json'), 'utf8'));
  const runtimeConfig = { API_BASE_URL: '/api', VWORLD_WEBGL_PUBLIC_KEY: 'TEST_ONLY_PUBLIC_KEY' };

  assert.deepEqual(manifest.vworldRuntimeArtifact, {
    source: 'scripts/templates/vworld.local.disabled.js',
    mode: 'key_free_disabled'
  });
  assert.equal(stagedShim.includes('LOCAL_STAGE_OVERRIDE'), false);
  assert.equal(stagedShim.includes('TEST_ONLY_PUBLIC_KEY'), false);
  assert.equal(stagedShim.includes('VWORLD_WEBGL_PUBLIC_KEY'), false);
  assert.equal(manifest.officialFootprintCache.source, 'empty_fallback');
  assert.equal(Array.isArray(stagedCache), true);
  assert.deepEqual(stagedCache, []);

  vm.runInNewContext(stagedShim, { window: { __UAV_RUNTIME_CONFIG__: runtimeConfig } });
  assert.deepEqual(runtimeConfig, { API_BASE_URL: '/api', VWORLD_WEBGL_PUBLIC_KEY: 'TEST_ONLY_PUBLIC_KEY' });

  console.log('Pages staging creates a key-free VWorld compatibility artifact and empty optional cache without altering runtime configuration or copying a local override.');
} finally {
  if (createdCache) await rm(localCachePath, { force: true });
  if (createdLocalOverride) await rm(localOverridePath, { force: true });
}
