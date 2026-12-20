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
