import { Container } from '@cloudflare/containers'
import { env } from 'cloudflare:workers'
import { surfaceReference } from './surface-reference.mjs'

const CONTAINER_ENV_KEYS = [
  'GIT_COMMIT',
  'UAV_ENVIRONMENT',
  'VWORLD_REFERER',
  'OFFICIAL_GIS_BRIDGE_URL',
  'OFFICIAL_GIS_BRIDGE_TOKEN',
  'OFFICIAL_GIS_BRIDGE_INBOUND_TOKEN',
  'VWORLD_OFFICIAL_DATA_API_KEY',
  'VWORLD_DATA_API_KEY',
  'MOLIT_BUILDING_HUB_SERVICE_KEY',
  'KMA_API_KEY',
  'KMA_SURFACE_API_KEY',
  'KMA_UPPER_AIR_API_KEY',
  'KMA_WIND_PROFILER_API_KEY',
  'UAV_CACHE_WRITE_TOKEN',
]

function containerEnvironment() {
  return Object.fromEntries(
    CONTAINER_ENV_KEYS.flatMap((key) => {
      const value = env[key]
      return typeof value === 'string' && value.trim() ? [[key, value]] : []
    }),
  )
}

function authorizationMatches(value, token) {
  const expected = `Bearer ${token ?? ''}`
  if (!token || !value || value.length !== expected.length) return false
  let difference = 0
  for (let index = 0; index < expected.length; index += 1) difference |= expected.charCodeAt(index) ^ value.charCodeAt(index)
  return difference === 0
}

function internalBridgeResponse(status, reason) {
  return Response.json(
    { available: false, official_available: false, status: 'unavailable', reason },
    { status, headers: { 'cache-control': 'no-store' } },
  )
}

async function proxyOfficialGisBridge(request, runtimeEnv) {
  if (!authorizationMatches(request.headers.get('authorization'), runtimeEnv.UAV_API_INTERNAL_TOKEN)) {
    return internalBridgeResponse(401, 'internal_bridge_authorization_required')
  }
  if (!runtimeEnv.OFFICIAL_GIS_BRIDGE || !runtimeEnv.UAV_API_INTERNAL_TOKEN) {
    return internalBridgeResponse(503, 'internal_bridge_unconfigured')
  }

  const sourceUrl = new URL(request.url)
  const bridgeRequest = new Request(
    `https://uav-official-gis-bridge.internal/api/canyon-width${sourceUrl.search}`,
    {
      method: 'GET',
      headers: { authorization: `Bearer ${runtimeEnv.UAV_API_INTERNAL_TOKEN}` },
    },
  )
  return runtimeEnv.OFFICIAL_GIS_BRIDGE.fetch(bridgeRequest)
}

export class UavApiContainer extends Container {
  defaultPort = 10000
  sleepAfter = '5m'
  envVars = containerEnvironment()
}

export default {
  async fetch(request, runtimeEnv) {
    const url = new URL(request.url)
    if (url.pathname === '/__internal/official-gis/canyon-width') {
      return proxyOfficialGisBridge(request, runtimeEnv)
    }
    if (url.pathname === '/api/kma/surface-reference') {
      return surfaceReference(request)
    }
    const container = runtimeEnv.UAV_API_CONTAINER.getByName('uav-api-staging')
    return container.fetch(request)
  },
}
