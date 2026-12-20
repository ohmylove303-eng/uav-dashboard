import assert from 'node:assert/strict';
import worker from '../../_worker.js';

const renderPayload = {
  available: false,
  estimated_height_m: null,
  estimated_floors: null,
  source: 'official_building_registry',
  source_chain: ['render', 'official_building_registry'],
  reason: 'official_registry_unavailable',
  selection_id: '11111111-2222-4333-8444-555555555555'
};

const originalFetch = globalThis.fetch;
globalThis.fetch = async (request) => {
  const url = new URL(request);
  assert.equal(url.origin, 'http://127.0.0.1:45678');
  return new Response(JSON.stringify(renderPayload), {
    headers: { 'content-type': 'application/json' }
  });
};

try {
  const response = await worker.fetch(
    new Request('https://uav-vercel.pages.dev/api/building-height?lat=37.5662952&lon=126.9779451'),
    { REMOTE_API_BASE: 'http://127.0.0.1:45678' }
  );
  const payload = await response.json();

  assert.deepEqual(payload, renderPayload);
  assert.equal('far_percent' in payload, false);
  assert.equal('bcr_percent' in payload, false);
} finally {
  globalThis.fetch = originalFetch;
}

process.stdout.write('worker preserves Render provenance without cache enrichment: passed\n');
