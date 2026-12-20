import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import process from 'node:process';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import worker from '../../_worker.js';
import { onRequest as pagesFunction } from '../../functions/[[path]].js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const evidenceArg = process.argv.indexOf('--evidence');
const evidencePath = evidenceArg >= 0
  ? path.resolve(process.argv[evidenceArg + 1])
  : path.join(root, '.omo/evidence/uav-map-building-weather-recovery/task-10-adapter-parity/adapter-parity.json');
const selectionId = '11111111-2222-4333-8444-555555555555';
const correlationId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const credentialMarker = 'SYNTHETIC_CREDENTIAL_MARKER';
const readPaths = [
  '/api/building-footprint',
  '/api/building-height',
  '/api/road-width',
  '/api/canyon-width',
  '/api/weather'
];

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const close = (server) => new Promise((resolve) => server.close(resolve));
const readBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};
const requestFromNode = async (request, origin) => {
  const body = ['GET', 'HEAD'].includes(request.method || 'GET') ? undefined : await readBody(request);
  return new Request(new URL(request.url || '/', origin), {
    method: request.method,
    headers: request.headers,
    body,
    duplex: body?.length ? 'half' : undefined
  });
};
const writeFetchResponse = async (response, nodeResponse) => {
  nodeResponse.writeHead(response.status, Object.fromEntries(response.headers));
  nodeResponse.end(Buffer.from(await response.arrayBuffer()));
};
const startFetchAdapter = async (handler) => {
  const server = createServer(async (request, response) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    await writeFetchResponse(await handler(await requestFromNode(request, origin)), response);
  });
  await listen(server);
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
};
const startNodeAdapter = async (remoteBase) => {
  const probe = createServer();
  await listen(probe);
  const port = probe.address().port;
  await close(probe);
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), LOCAL_API_BASE: '', BACKEND_API_BASE: '', REMOTE_API_BASE: remoteBase },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    try { if ((await fetch(`${baseUrl}/runtime-config.js`)).ok) return { child, baseUrl }; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.kill('SIGTERM');
  throw new Error(`Node adapter did not start on ${baseUrl}`);
};

const calls = [];
const renderServer = createServer(async (request, response) => {
  const body = await readBody(request);
  const url = new URL(request.url || '/', 'http://render.test');
  calls.push({ method: request.method, path: url.pathname, body: body.toString('utf8') });
  const scenario = url.searchParams.get('scenario');
  if (scenario === 'html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>SPA fallback</title>');
    return;
  }
  if (scenario && /^\d{3}$/.test(scenario)) {
    const status = Number(scenario);
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: `render_${status}`, reason: `render_status_${status}`, source_chain: ['render'] }));
    return;
  }
  if (url.pathname === '/health') {
    response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ ok: true, owner: 'render' }));
    return;
  }
  let payload = {};
  try { payload = body.length ? JSON.parse(body.toString('utf8')) : {}; } catch {}
  const echoedSelectionId = url.searchParams.get('selection_id') || payload.selection_id || selectionId;
  if (echoedSelectionId === 'malformed-uuid') {
    response.writeHead(422, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify({ error: 'invalid_selection_id', reason: 'malformed_uuid', selection_id: echoedSelectionId, source_chain: ['render'] }));
    return;
  }
  const result = {
    available: false,
    endpoint: url.pathname,
    owner: 'render',
    reason: `${url.pathname.slice(5).replaceAll('-', '_')}_unavailable`,
    selection_id: echoedSelectionId,
    source_chain: ['render', 'authoritative_source']
  };
  if (url.pathname === '/api/evaluate') {
    Object.assign(result, { correlation_id: correlationId, final_judgment: 'NO_GO', no_go: { canonical: true } });
  }
  response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'x-semantic-owner': 'render' });
  response.end(JSON.stringify(result));
});
await listen(renderServer);
const renderBase = `http://127.0.0.1:${renderServer.address().port}`;

const workerAdapter = await startFetchAdapter((request) => worker.fetch(request, {
  REMOTE_API_BASE: renderBase,
  ASSETS: { fetch: async () => new Response('<!doctype html><title>assets</title>', { headers: { 'content-type': 'text/html' } }) }
}));
const functionAdapter = await startFetchAdapter((request) => pagesFunction({
  request,
  env: { REMOTE_API_BASE: renderBase },
  next: async () => new Response('<!doctype html><title>pages</title>', { headers: { 'content-type': 'text/html' } })
}));
const stageIndex = await readFile(path.join(root, '.pages-stage/index.html'), 'utf8').catch(() => '<!doctype html><title>missing stage</title>');
const stageAdapter = await startFetchAdapter((request) => pagesFunction({
  request,
  env: { REMOTE_API_BASE: renderBase },
  next: async () => new Response(stageIndex, { headers: { 'content-type': 'text/html' } })
}));

const nodeAdapter = await startNodeAdapter(renderBase);

const servicesSource = await readFile(path.join(root, 'js/app-services.js'), 'utf8');
const browserCalls = [];
const browserWindow = { location: { hostname: 'uav-vercel.pages.dev', protocol: 'https:' }, __UAV_RUNTIME_CONFIG__: {}, AppUtils: {} };
const browserFetch = async (input, init) => {
  const target = new URL(String(input), renderBase);
  browserCalls.push({ url: target.href, method: init?.method || 'GET' });
  return fetch(target, init);
};
const browserContext = vm.createContext({
  AbortController, Array, Boolean, Error, Headers, JSON, Map, Math, Number, Object, Promise,
  Response, Set, String, URL, URLSearchParams, clearTimeout, fetch: browserFetch, setTimeout, window: browserWindow
});
vm.runInContext(servicesSource, browserContext, { filename: 'js/app-services.js' });
const browserServices = browserWindow.AppServices.create({ remoteApiBase: renderBase });

const adapters = [
  { name: 'node', request: (pathValue, init) => fetch(`${nodeAdapter.baseUrl}${pathValue}`, init) },
  { name: 'worker-http', request: (pathValue, init) => fetch(`${workerAdapter.baseUrl}${pathValue}`, init) },
  { name: 'pages-function-http', request: (pathValue, init) => fetch(`${functionAdapter.baseUrl}${pathValue}`, init) },
  { name: 'pages-stage-http', request: (pathValue, init) => fetch(`${stageAdapter.baseUrl}${pathValue}`, init) },
  { name: 'browser-service', request: (pathValue, init) => browserServices.fetchApiWithFallback(pathValue, init) }
];
const observations = [];
const recordCallDeltas = (upstreamBefore, browserBefore) => {
  Object.assign(observations.at(-1), {
    upstream_call_delta: calls.length - upstreamBefore,
    browser_fetch_delta: browserCalls.length - browserBefore
  });
};
const observe = async (adapter, scenario, pathValue, init) => {
  const response = await adapter.request(pathValue, init);
  const text = await response.text();
  const contentType = response.headers.get('content-type') || '';
  let body = null;
  try { body = JSON.parse(text); } catch {}
  observations.push({ adapter: adapter.name, scenario, status: response.status, contentType, body });
  assert.match(contentType, /json/i, `${adapter.name} ${scenario} must return JSON`);
  assert.ok(body && typeof body === 'object' && !Array.isArray(body), `${adapter.name} ${scenario} must return a JSON object`);
  return { response, body };
};

const failures = [];
const invalidWorkerAdapter = await startFetchAdapter((request) => worker.fetch(request, { REMOTE_API_BASE: 'https://unknown.invalid' }));
const invalidFunctionAdapter = await startFetchAdapter((request) => pagesFunction({
  request, env: { REMOTE_API_BASE: 'https://unknown.invalid' }, next: async () => new Response('not found')
}));
const invalidStageAdapter = await startFetchAdapter((request) => pagesFunction({
  request, env: { REMOTE_API_BASE: 'https://unknown.invalid' }, next: async () => new Response(stageIndex)
}));
const invalidNodeAdapter = await startNodeAdapter('https://unknown.invalid');
try {
  for (const adapter of adapters) {
    try {
    for (const endpoint of readPaths) {
      const { response, body } = await observe(adapter, endpoint, `${endpoint}?selection_id=${selectionId}`);
      assert.equal(response.status, 200);
      assert.equal(body.owner, 'render', `${adapter.name} must not replace Render body`);
      assert.equal(body.selection_id, selectionId);
      assert.equal('correlation_id' in body, false, `${adapter.name} read endpoint must not create correlation_id`);
    }
    const evaluation = await observe(adapter, 'evaluate', '/api/evaluate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ selection_id: selectionId })
    });
    assert.equal(evaluation.response.status, 200);
    assert.equal(evaluation.body.owner, 'render');
    assert.equal(evaluation.body.correlation_id, correlationId);
    assert.equal(evaluation.body.final_judgment, 'NO_GO');
    assert.deepEqual(evaluation.body.no_go, { canonical: true });
    const health = await observe(adapter, 'health', '/health');
    assert.equal(health.body.owner, 'render');
    for (const status of [401, 502, 520]) {
      const hostile = await observe(adapter, `upstream-${status}`, `/api/weather?scenario=${status}`);
      assert.equal(hostile.response.status, status);
      assert.equal(hostile.body.error, `render_${status}`);
    }
    const html = await observe(adapter, 'upstream-html', '/api/weather?scenario=html');
    assert.equal(html.response.status, 502);
    assert.equal(html.body.error, 'upstream_non_json');
    const unknown = await observe(adapter, 'unknown-api', '/api/unknown');
    assert.equal(unknown.body.owner, 'render');
    const malformed = await observe(adapter, 'malformed-uuid', '/api/building-height?selection_id=malformed-uuid');
    assert.equal(malformed.response.status, 422);
    assert.equal(malformed.body.reason, 'malformed_uuid');
    assert.equal('correlation_id' in malformed.body, false);

    const carriers = [
      ['query', `/api/weather?api_key=${credentialMarker}`, undefined],
      ['header', '/api/weather', { headers: { 'x-vworld-api-key': credentialMarker } }],
      ['top-body', '/api/evaluate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ api_key: credentialMarker }) }],
      ['nested-body', '/api/evaluate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nested: { vworldApiKey: credentialMarker } }) }],
      ['wms-query', `/api/vworld-wms?key=${credentialMarker}`, undefined]
    ];
    for (const [carrier, pathValue, init] of carriers) {
      const before = calls.length;
      const browserBefore = browserCalls.length;
      const blocked = await observe(adapter, `credential-${carrier}`, pathValue, init);
      recordCallDeltas(before, browserBefore);
      assert.equal(blocked.response.status, 400);
      assert.equal(blocked.body.error, 'client_vworld_key_not_allowed');
      assert.equal(calls.length, before, `${adapter.name} ${carrier} must make zero upstream calls`);
      if (adapter.name !== 'browser-service') {
        assert.equal(blocked.response.headers.get('x-uav-adapter-policy'), 'rejected-before-upstream');
        assert.equal(blocked.response.headers.get('x-uav-adapter-upstream-calls'), '0');
      }
    }
    const beforeCache = calls.length;
    const browserBeforeCache = browserCalls.length;
    const cache = await observe(adapter, 'cache-post', '/api/building-footprint/cache', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    recordCallDeltas(beforeCache, browserBeforeCache);
    assert.equal(cache.response.status, 405);
    assert.equal(calls.length, beforeCache, `${adapter.name} cache POST must make zero upstream calls`);
    if (adapter.name !== 'browser-service') {
      assert.equal(cache.response.headers.get('x-uav-adapter-policy'), 'rejected-before-upstream');
      assert.equal(cache.response.headers.get('x-uav-adapter-upstream-calls'), '0');
    }
    } catch (error) {
      failures.push({ adapter: adapter.name, name: error.name, message: error.message, stack: error.stack });
    }
  }
  for (const adapter of [
    { name: 'node-unknown-host', request: (pathValue, init) => fetch(`${invalidNodeAdapter.baseUrl}${pathValue}`, init) },
    { name: 'worker-unknown-host', request: (pathValue, init) => fetch(`${invalidWorkerAdapter.baseUrl}${pathValue}`, init) },
    { name: 'function-unknown-host', request: (pathValue, init) => fetch(`${invalidFunctionAdapter.baseUrl}${pathValue}`, init) },
    { name: 'stage-unknown-host', request: (pathValue, init) => fetch(`${invalidStageAdapter.baseUrl}${pathValue}`, init) }
  ]) {
    try {
      const before = calls.length;
      const browserBefore = browserCalls.length;
      const result = await observe(adapter, 'unknown-render-host', '/api/weather');
      recordCallDeltas(before, browserBefore);
      assert.equal(result.response.status, 502);
      assert.equal(result.body.error, 'invalid_render_host');
      assert.equal(calls.length, before, `${adapter.name} must make zero upstream calls`);
    } catch (error) {
      failures.push({ adapter: adapter.name, name: error.name, message: error.message, stack: error.stack });
    }
  }
} finally {
  nodeAdapter.child.kill('SIGTERM');
  invalidNodeAdapter.child.kill('SIGTERM');
  await Promise.all([
    close(workerAdapter.server), close(functionAdapter.server), close(stageAdapter.server),
    close(invalidWorkerAdapter.server), close(invalidFunctionAdapter.server), close(invalidStageAdapter.server),
    close(renderServer)
  ]);
}

const failure = failures.length ? new AggregateError(failures.map((item) => new Error(`${item.adapter}: ${item.message}`)), 'adapter parity failures') : null;

const report = {
  generated_at: new Date().toISOString(),
  command: `node tests/contracts/adapter-parity-runner.mjs --evidence ${path.relative(root, evidencePath)}`,
  pass: failure === null,
  failures,
  adapters: adapters.map(({ name }) => name),
  endpoints: [...readPaths, '/api/evaluate', '/health'],
  upstream_call_count: calls.length,
  browser_fetch_count: browserCalls.length,
  observations
};
await mkdir(path.dirname(evidencePath), { recursive: true });
await writeFile(evidencePath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
if (failure) throw failure;
process.stdout.write(`adapter parity: ${observations.length} assertions across ${adapters.length} adapters passed\n`);
