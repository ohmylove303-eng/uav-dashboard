import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { staticFiles } from './static-files.js';
import { fileURLToPath } from 'node:url';
import {
  handleJsonSurface,
  isSensitiveStaticPath,
  noCacheHeaders,
  runtimeConfigFor
} from './adapter-contract.js';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 8000);
const runtimeConfigPath = String(process.env.UAV_RUNTIME_CONFIG_PATH || '').trim();
const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'application/javascript; charset=utf-8'],
  ['.mjs', 'application/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'], ['.svg', 'image/svg+xml'], ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'], ['.txt', 'text/plain; charset=utf-8']
]);

const readBody = async (request) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
};

const parseEnvText = (text) => {
  const result = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    result[match[1]] = value;
  }
  return result;
};

const loadRuntimeEnv = async () => {
  const local = runtimeConfigPath ? parseEnvText(await fs.readFile(runtimeConfigPath, 'utf8')) : {};
  return { ...local, ...process.env, LOCAL_HTTP_API_BASE: `http://127.0.0.1:${port}` };
};

const send = (response, status, body, headers = {}) => {
  response.writeHead(status, {
    ...noCacheHeaders,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Requested-With',
    ...headers
  });
  response.end(body);
};

const toFetchRequest = async (request, url) => {
  const body = ['GET', 'HEAD'].includes(String(request.method || 'GET').toUpperCase()) ? undefined : await readBody(request);
  return new Request(url, {
    method: request.method,
    headers: request.headers,
    body,
    duplex: body?.length ? 'half' : undefined
  });
};

const sendFetchResponse = async (fetchResponse, response) => {
  const headers = Object.fromEntries(fetchResponse.headers);
  send(response, fetchResponse.status, Buffer.from(await fetchResponse.arrayBuffer()), headers);
};

const redactLogValue = (value) => String(value || '')
  .replace(/[\r\n]+/g, ' ')
  .replace(/(^|[^A-Za-z0-9])(_*(?:(?:next[_-]?public|vite)[_-]?vworld[_-]?api[_-]?key|vworld(?:[_-]?(?:data|official[_-]?data))?[_-]?api[_-]?key|vworld[_-]?key|api[_-]?key|token|key)_*)=([^\s&#|,;]+)/gi, '$1$2=[redacted]');

const serveStatic = async (response, filePath) => {
  try {
    const body = await fs.readFile(filePath);
    const filename = path.basename(filePath).toLowerCase();
    const executable = filename === 'index.html' || filename === 'runtime-config.js' || filename === 'vworld.local.js'
      || filename === 'app.bundle.js' || (filePath.includes(`${path.sep}js${path.sep}`) && filename.startsWith('app-'));
    send(response, 200, body, {
      'Content-Type': mimeTypes.get(path.extname(filePath).toLowerCase()) || 'application/octet-stream',
      ...(executable ? noCacheHeaders : {})
    });
  } catch {
    send(response, 404, 'File not found', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
};

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url || '/', `http://${request.headers.host || '127.0.0.1'}`);
    console.log(`[uav-vercel] ${request.method || 'GET'} ${url.pathname}${url.search ? '?…' : ''}`);

    if (url.pathname === '/runtime-config.js') {
      send(response, 200, `window.__UAV_RUNTIME_CONFIG__ = ${JSON.stringify(runtimeConfigFor(await loadRuntimeEnv()))};`, {
        'Content-Type': 'application/javascript; charset=utf-8'
      });
      return;
    }
    if (url.pathname === '/__app_error__') {
      let payload = {};
      if (String(request.method).toUpperCase() === 'POST') {
        const body = await readBody(request);
        try { payload = body.length <= 8192 ? JSON.parse(body.toString('utf8')) : { message: 'app_error_payload_too_large' }; }
        catch { payload = { message: 'invalid_app_error_payload' }; }
      }
      const line = `[${new Date().toISOString()}] ${redactLogValue(payload.message)} | ${redactLogValue(payload.url)} | ${redactLogValue(payload.line)}:${redactLogValue(payload.col)} | ${redactLogValue(payload.error)}\n`;
      if (process.env.UAV_APP_ERROR_LOG) await fs.appendFile(process.env.UAV_APP_ERROR_LOG, line).catch(() => {});
      send(response, 204, '');
      return;
    }
    if (url.pathname === '/health' || url.pathname.startsWith('/api/')) {
      await sendFetchResponse(await handleJsonSurface(await toFetchRequest(request, url), await loadRuntimeEnv()), response);
      return;
    }
    if (isSensitiveStaticPath(url.pathname)) {
      send(response, 404, 'File not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';
    const filePath = path.resolve(rootDir, `.${pathname}`);
    if (!filePath.startsWith(rootDir + path.sep)) {
      send(response, 403, 'Forbidden', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    if (pathname === '/vworld.local.js') {
      await serveStatic(response, path.join(rootDir, 'scripts', 'templates', 'vworld.local.disabled.js'));
      return;
    }
    if (pathname === '/official-footprint-cache.json') {
      send(response, 200, '[]', { 'Content-Type': 'application/json; charset=utf-8' });
      return;
    }
    if (!staticFiles.includes(pathname.slice(1))) {
      send(response, 404, 'File not found', { 'Content-Type': 'text/plain; charset=utf-8' });
      return;
    }
    await serveStatic(response, filePath);
  } catch (error) {
    send(response, 500, JSON.stringify({ error: 'internal_adapter_error', reason: String(error?.message || error) }), {
      'Content-Type': 'application/json; charset=utf-8'
    });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[uav-vercel] local adapter listening on http://127.0.0.1:${port}`);
});
