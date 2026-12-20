export const DEFAULT_RENDER_API_BASE = 'https://uav-dashboard-staging.onrender.com';

export const noCacheHeaders = Object.freeze({
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  Pragma: 'no-cache',
  Expires: '0'
});

const credentialNames = new Set([
  'key', 'apikey', 'token', 'accesstoken', 'authorization', 'password', 'secret',
  'vworldkey', 'vworldapikey', 'vworlddataapikey', 'vworldofficialdataapikey',
  'nextpublicvworldapikey', 'vitevworldapikey', 'xvworldkey', 'xvworldapikey',
  'xvworlddataapikey', 'xvworldofficialdataapikey'
]);
const hopByHopHeaders = new Set([
  'connection', 'content-length', 'transfer-encoding', 'keep-alive',
  'proxy-connection', 'accept-encoding', 'host', 'cookie', 'cf-access-jwt-assertion', 'referer'
]);
const allowedWmsLayers = new Set(['lt_l_sprd', 'lt_c_spbd', 'lt_c_adsigg', 'lt_l_frstclimb']);
const rejectedBeforeUpstreamHeaders = Object.freeze({
  'X-UAV-Adapter-Policy': 'rejected-before-upstream',
  'X-UAV-Adapter-Upstream-Calls': '0'
});

export const jsonResponse = (payload, status = 200, headers = {}) => new Response(JSON.stringify(payload), {
  status,
  headers: { ...noCacheHeaders, 'Content-Type': 'application/json; charset=utf-8', ...headers }
});

const normalizedName = (name) => String(name || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
export const isCredentialName = (name) => credentialNames.has(normalizedName(name));

const credentialInValue = (value) => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const match = credentialInValue(item);
      if (match) return match;
    }
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  for (const [name, entry] of Object.entries(value)) {
    if (isCredentialName(name)) return name;
    const match = credentialInValue(entry);
    if (match) return match;
  }
  return null;
};

const credentialInBody = async (request) => {
  if (['GET', 'HEAD'].includes(request.method.toUpperCase())) return null;
  try {
    const text = (await request.clone().text()).trim();
    if (!text || !/^[{[]/.test(text)) return null;
    return credentialInValue(JSON.parse(text));
  } catch {
    return null;
  }
};

export const publicPolicyResponse = async (request, url = new URL(request.url)) => {
  const queryMatch = [...url.searchParams.keys()].find(isCredentialName);
  const headerMatch = [...request.headers.keys()].find(isCredentialName);
  if (queryMatch || headerMatch || await credentialInBody(request)) {
    return jsonResponse({ error: 'client_vworld_key_not_allowed' }, 400, rejectedBeforeUpstreamHeaders);
  }
  if (url.pathname === '/api/building-footprint/cache' && !['GET', 'HEAD'].includes(request.method.toUpperCase())) {
    return jsonResponse({ error: 'public_cache_write_not_allowed' }, 405, { Allow: 'GET, HEAD', ...rejectedBeforeUpstreamHeaders });
  }
  return null;
};

const renderBase = (configured) => {
  let url;
  try {
    url = new URL(String(configured || DEFAULT_RENDER_API_BASE));
  } catch {
    return null;
  }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname) && url.protocol === 'http:';
  const render = url.protocol === 'https:' && (url.hostname === 'onrender.com' || url.hostname.endsWith('.onrender.com'));
  return loopback || render ? url : null;
};

const forwardedHeaders = (request) => {
  const headers = new Headers(request.headers);
  for (const name of [...headers.keys()]) {
    if (hopByHopHeaders.has(name.toLowerCase()) || isCredentialName(name)) headers.delete(name);
  }
  return headers;
};

export const proxyRenderJson = async (request, env = {}) => {
  const requestUrl = new URL(request.url);
  const base = renderBase(env.REMOTE_API_BASE);
  if (!base) {
    return jsonResponse({ error: 'invalid_render_host', reason: 'render_host_not_allowed', source_chain: ['adapter'] }, 502);
  }
  const target = new URL(`${requestUrl.pathname}${requestUrl.search}`, base);
  let upstream;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers: forwardedHeaders(request),
      body: ['GET', 'HEAD'].includes(request.method.toUpperCase()) ? undefined : await request.clone().arrayBuffer(),
      signal: AbortSignal.timeout(Number(env.UPSTREAM_TIMEOUT_MS || 65_000))
    });
  } catch (error) {
    return jsonResponse({
      error: 'render_unavailable',
      reason: 'render_transport_error',
      message: String(error?.message || error || 'upstream unavailable'),
      source_chain: ['render']
    }, 502);
  }
  const text = await upstream.text();
  const contentType = upstream.headers.get('content-type') || '';
  try {
    if (!/json/i.test(contentType)) throw new Error('non-json content type');
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('non-object JSON');
  } catch {
    return jsonResponse({
      error: 'upstream_non_json',
      reason: 'render_contract_violation',
      upstream_status: upstream.status,
      source_chain: ['render']
    }, 502);
  }
  const headers = new Headers(noCacheHeaders);
  headers.set('Content-Type', contentType);
  const semanticOwner = upstream.headers.get('x-semantic-owner');
  if (semanticOwner) headers.set('X-Semantic-Owner', semanticOwner);
  return new Response(text, { status: upstream.status, headers });
};

export const proxyVworldWms = async (request, env = {}) => {
  const url = new URL(request.url);
  const layer = String(url.searchParams.get('layers') || '').trim();
  if (!allowedWmsLayers.has(layer)) return jsonResponse({ error: 'invalid_wms_layer' }, 400);
  const key = String(env.VWORLD_DATA_API_KEY || env.VWORLD_OFFICIAL_DATA_API_KEY || '').trim();
  if (!key) return jsonResponse({ error: 'vworld_wms_unavailable', reason: 'server_credential_missing' }, 503);
  const target = new URL('https://api.vworld.kr/req/wms');
  for (const [name, value] of url.searchParams) {
    if (!isCredentialName(name)) target.searchParams.append(name, value);
  }
  target.searchParams.set('key', key);
  try {
    const upstream = await fetch(target, { headers: { Accept: 'image/png,image/*;q=0.9' } });
    const contentType = upstream.headers.get('content-type') || '';
    if (!upstream.ok || !contentType.toLowerCase().startsWith('image/')) {
      return jsonResponse({ error: 'vworld_wms_unavailable', reason: 'vendor_response_invalid', upstream_status: upstream.status }, 502);
    }
    return new Response(upstream.body, { status: upstream.status, headers: { ...noCacheHeaders, 'Content-Type': contentType } });
  } catch (error) {
    return jsonResponse({ error: 'vworld_wms_unavailable', reason: 'vendor_transport_error', message: String(error?.message || error) }, 502);
  }
};

export const handleJsonSurface = async (request, env = {}) => {
  const url = new URL(request.url);
  const blocked = await publicPolicyResponse(request, url);
  if (blocked) return blocked;
  if (url.pathname === '/api/vworld-wms' && request.method === 'GET') return proxyVworldWms(request, env);
  return proxyRenderJson(request, env);
};

export const runtimeConfigFor = (env = {}) => {
  const webglPublicKey = String(env.VWORLD_WEBGL_PUBLIC_KEY || '').trim();
  const wmsAvailable = Boolean(String(env.VWORLD_DATA_API_KEY || env.VWORLD_OFFICIAL_DATA_API_KEY || '').trim());
  return {
    API_BASE_URL: '/api',
    VITE_API_URL: '/api',
    VITE_API_BASE_URL: '/api',
    REMOTE_API_BASE: String(env.REMOTE_API_BASE || DEFAULT_RENDER_API_BASE).replace(/\/+$/, ''),
    LOCAL_API_BASE: String(env.LOCAL_API_BASE || 'https://127.0.0.1:8443').replace(/\/+$/, ''),
    LOCAL_HTTP_API_BASE: String(env.LOCAL_HTTP_API_BASE || 'http://127.0.0.1:8000').replace(/\/+$/, ''),
    // This public capability flag prevents MapLibre from decoding this adapter's
    // typed JSON unavailable receipt as a raster WMS tile. It never exposes a key.
    VWORLD_WMS_AVAILABLE: wmsAvailable,
    ...(webglPublicKey ? { VWORLD_WEBGL_PUBLIC_KEY: webglPublicKey } : {})
  };
};

export const isSensitiveStaticPath = (pathname = '') => {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return true; }
  const filename = decoded.split('/').pop().toLowerCase();
  return filename === '.env' || filename.startsWith('.env.') || filename.endsWith('.env');
};
