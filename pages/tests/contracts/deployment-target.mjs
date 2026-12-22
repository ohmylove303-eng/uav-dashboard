import assert from 'node:assert/strict';
import { runtimeConfigFor, handleJsonSurface } from '../../adapter-contract.js';
import { onRequest } from '../../functions/[[path]].js';

const remote = 'https://uav-dashboard-staging.onrender.com';
const request = new Request('https://preview.uav-vercel.pages.dev/runtime-config.js');
const conflicting = { REMOTE_API_BASE: 'https://other.onrender.com', VWORLD_DATA_API_KEY: 'TEST_ONLY' };
const config = await (await onRequest({ request, env: conflicting })).text();
assert.equal(config, 'window.__UAV_RUNTIME_CONFIG__ = ' + JSON.stringify(runtimeConfigFor({})) + ';');
assert.equal(runtimeConfigFor({}).REMOTE_API_BASE, remote);
assert.equal(runtimeConfigFor({}).VWORLD_WMS_AVAILABLE, false);
assert.equal(runtimeConfigFor({ REMOTE_API_BASE: 'http://127.0.0.1:1234' }).REMOTE_API_BASE, 'http://127.0.0.1:1234');
const alias = 'recovery-dde2671.uav-vercel.pages.dev';
const previewEnv = { ...conflicting, VWORLD_WEBGL_PUBLIC_KEY: 'fixture_public_webgl_preview', OFFICIAL_GIS_BRIDGE_TOKEN: 'private_fixture' };
for (const host of [alias, 'uav-vercel.pages.dev', 'other.uav-vercel.pages.dev', alias + '.example.org']) {
  const previewRequest = new Request('https://' + host + '/runtime-config.js');
  const response = await onRequest({ request: previewRequest, env: previewEnv });
  const publicEnv = host === alias ? { VWORLD_WEBGL_PUBLIC_KEY: previewEnv.VWORLD_WEBGL_PUBLIC_KEY } : {};
  assert.equal(await response.text(), 'window.__UAV_RUNTIME_CONFIG__ = ' + JSON.stringify(runtimeConfigFor(publicEnv)) + ';');
  assert.match(response.headers.get('cache-control'), /no-store/);
}
const original = globalThis.fetch;
try {
  const targets = [];
  globalThis.fetch = async url => {
    targets.push(String(url));
    return Response.json({ ok: true });
  };
  for (const path of ['/health', '/api/weather?lat=37&lon=127']) {
    const req = new Request(new URL(path, request.url));
    await handleJsonSurface(req);
    await onRequest({ request: req, env: conflicting });
    assert.deepEqual(targets.splice(0), [remote + path, remote + path]);
  }
} finally {
  globalThis.fetch = original;
}
console.log('Local and public preview use the same upstream without forwarding environment secrets');
