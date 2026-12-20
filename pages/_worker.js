import {
  handleJsonSurface,
  isSensitiveStaticPath,
  noCacheHeaders,
  runtimeConfigFor
} from './adapter-contract.js';

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url);
    if (isSensitiveStaticPath(url.pathname)) {
      return new Response('not found', { status: 404, headers: { ...noCacheHeaders, 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (url.pathname === '/runtime-config.js') {
      return new Response(`window.__UAV_RUNTIME_CONFIG__ = ${JSON.stringify(runtimeConfigFor(env))};`, {
        headers: { ...noCacheHeaders, 'Content-Type': 'application/javascript; charset=utf-8' }
      });
    }
    if (url.pathname === '/__app_error__') return new Response('', { status: 204, headers: noCacheHeaders });
    if (url.pathname === '/health' || url.pathname.startsWith('/api/')) return handleJsonSurface(request, env);
    return env.ASSETS.fetch(request);
  }
};
