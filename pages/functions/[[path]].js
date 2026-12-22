import {
  handleJsonSurface,
  isSensitiveStaticPath,
  noCacheHeaders,
  runtimeConfigFor
} from '../adapter-contract.js';

export async function onRequest({ request, env = {}, next }) {
  // Keep server credentials out of the runtime config, including on other preview hosts.
  const url = new URL(request.url);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) {
    env = url.origin === 'https://recovery-dde2671.uav-vercel.pages.dev' && url.pathname === '/runtime-config.js'
      ? { VWORLD_WEBGL_PUBLIC_KEY: env.VWORLD_WEBGL_PUBLIC_KEY }
      : {};
  }
  if (isSensitiveStaticPath(url.pathname)) return new Response('not found', { status: 404 });
  if (url.pathname === '/runtime-config.js') {
    return new Response(`window.__UAV_RUNTIME_CONFIG__ = ${JSON.stringify(runtimeConfigFor(env))};`, {
      headers: { ...noCacheHeaders, 'Content-Type': 'application/javascript; charset=utf-8' }
    });
  }
  if (url.pathname === '/__app_error__') return new Response('', { status: 204, headers: noCacheHeaders });
  if (url.pathname === '/health' || url.pathname.startsWith('/api/')) return handleJsonSurface(request, env);
  const response = await next();
  const filename = url.pathname.split('/').pop().toLowerCase();
  const executable = url.pathname === '/' || filename === 'index.html' || filename === 'runtime-config.js'
    || filename === 'vworld.local.js' || filename === 'app.bundle.js'
    || (url.pathname.startsWith('/js/') && filename.startsWith('app-'));
  if (!executable) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(noCacheHeaders)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
