import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../js/app-services.js', import.meta.url), 'utf8');

const createServices = ({ hostname, protocol, runtimeConfig }) => {
  const requestedUrls = [];
  const window = {
    location: { hostname, protocol },
    __UAV_RUNTIME_CONFIG__: runtimeConfig,
    AppUtils: {}
  };
  const context = vm.createContext({
    AbortController,
    Array,
    Boolean,
    Error,
    Headers,
    JSON,
    Map,
    Math,
    Number,
    Object,
    Promise,
    Response,
    Set,
    String,
    URL,
    URLSearchParams,
    clearTimeout,
    fetch: async (url) => {
      requestedUrls.push(String(url));
      return new Response(JSON.stringify({ available: true }), {
        headers: { 'content-type': 'application/json' }
      });
    },
    setTimeout,
    window
  });

  vm.runInContext(source, context, { filename: 'js/app-services.js' });
  return {
    requestedUrls,
    services: window.AppServices.create({ remoteApiBase: 'https://uav-dashboard.onrender.com' })
  };
};

{
  const { requestedUrls, services } = createServices({
    hostname: 'uav-vercel.pages.dev',
    protocol: 'https:',
    runtimeConfig: {
      LOCAL_HTTP_API_BASE: 'http://127.0.0.1:8000',
      LOCAL_API_BASE: 'https://127.0.0.1:8443'
    }
  });

  await services.fetchApiWithFallback('/api/weather');

  assert.deepEqual(requestedUrls, ['/api/weather'], 'production must use the Pages API proxy before any local API base');
}

{
  const { requestedUrls, services } = createServices({
    hostname: 'uav-vercel.pages.dev',
    protocol: 'https:',
    runtimeConfig: {
      LOCAL_HTTP_API_BASE: 'http://127.0.0.1:8000',
      LOCAL_API_BASE: 'https://127.0.0.1:8443'
    }
  });

  await services.fetchJsonWithApiFallback('/api/road-width');

  assert.deepEqual(requestedUrls, ['/api/road-width'], 'production road width must not probe local API bases');
}

{
  const { requestedUrls, services } = createServices({
    hostname: '127.0.0.1',
    protocol: 'http:',
    runtimeConfig: {
      LOCAL_HTTP_API_BASE: 'http://127.0.0.1:8000',
      LOCAL_API_BASE: 'https://127.0.0.1:8443'
    }
  });

  await services.fetchApiWithFallback('/api/weather');

  assert.deepEqual(requestedUrls, ['http://127.0.0.1:8000/api/weather'], 'local development must retain its local API path');
}

process.stdout.write('app-services runtime API targets: passed\n');
