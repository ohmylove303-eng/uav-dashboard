const collections = 'https://wis2box.kma.go.kr/oapi/collections/'
const synop = 'urn:wmo:md:kr-kma:core.surface-based-observations.synop'
const selectionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const maxAgeMs = 60 * 60 * 1000
const maxDistanceKm = 50

function validPoint(lon, lat) {
  return Number.isFinite(lon) && Math.abs(lon) <= 180 && Number.isFinite(lat) && Math.abs(lat) <= 90
}

function kmBetween([lon, lat], [otherLon, otherLat]) {
  const radians = Math.PI / 180
  const a = Math.sin((lat - otherLat) * radians / 2) ** 2
    + Math.cos(lat * radians) * Math.cos(otherLat * radians) * Math.sin((lon - otherLon) * radians / 2) ** 2
  return 12742 * Math.asin(Math.min(1, Math.sqrt(a)))
}

function nearestStation(features, point) {
  let nearest = null
  for (const feature of features) {
    const { id, geometry, properties: p } = feature ?? {}
    const coordinates = geometry?.coordinates
    if (geometry?.type !== 'Point' || !Array.isArray(coordinates) || !validPoint(...coordinates)) continue
    if (!/^0-20000-0-47\d{3}$/.test(id) || p?.wigos_station_identifier !== id
        || p.territory_name !== 'KOR' || p.status !== 'operational' || p.facility_type !== 'landFixed'
        || !Array.isArray(p.topics) || !p.topics.some(t => typeof t === 'string' && t.endsWith('/synop'))) continue
    const distance = kmBetween(coordinates, point)
    if (distance <= maxDistanceKm && (!nearest || distance < nearest.distance)) {
      nearest = { id, coordinates, distance, name: p.name }
    }
  }
  return nearest
}

function latestObservation(features, station, now) {
  // Match the report's end time. Wind represents an interval, unlike temperature.
  const reports = features.filter(f => f?.properties?.wigos_station_identifier === station.id)
  const latest = Math.max(...reports.map(f => Date.parse(f.properties.reportTime)))
  if (!Number.isFinite(latest) || latest > now || now - latest >= maxAgeMs) return null
  const timestamp = new Date(latest).toISOString().replace('.000Z', 'Z')
  const reportId = station.id + '-' + timestamp.replace(/\D/g, '').slice(0, 12)
  const rows = reports.filter(({ properties: p, geometry }) =>
    p.reportTime === timestamp && p.reportId === reportId && geometry?.type === 'Point'
    && Array.isArray(geometry.coordinates) && validPoint(...geometry.coordinates)
    && kmBetween(station.coordinates, geometry.coordinates) < 1)
  function read(name, units, min, max) {
    const matches = rows.filter(({ properties: p }) => p.name === name)
    if (matches.length !== 1) return null
    const p = matches[0].properties
    const period = String(p.phenomenonTime).split('/')
    if (period.at(-1) !== timestamp || period.length > 2 || !(Date.parse(period[0]) <= latest)
        || Date.parse(period[0]) < latest - maxAgeMs) return null
    if (p.units !== units || !Number.isFinite(p.value) || p.value < min || p.value > max) return null
    return Number(p.value.toFixed(3))
  }
  const windSpeed = read('wind_speed', 'm/s', 0, 150)
  const direction = read('wind_direction', 'deg', 0, 360)
  if (windSpeed === null || direction === null) return null
  const visibility = read('horizontal_visibility', 'm', 0, 200000)
  return {
    station_id: station.id,
    station_name: station.name,
    distance_km: Number(station.distance.toFixed(2)),
    observed_at_utc: timestamp,
    wind_speed_mps: windSpeed,
    wind_direction_deg: direction,
    visibility_km: visibility === null ? null : visibility / 1000,
    temperature_c: read('air_temperature', 'Celsius', -90, 65),
  }
}

async function readFeatures(url, fetchImpl, signal, ttl) {
  const response = await fetchImpl(url, {
    signal, redirect: 'manual', headers: { accept: 'application/geo+json' },
    cf: { cacheEverything: true, cacheTtlByStatus: { '200': ttl, '400-599': -1 } },
  })
  if (!response.ok) throw new Error('provider_unavailable')
  const body = await response.json()
  if (body?.type !== 'FeatureCollection' || !Array.isArray(body.features)) throw new Error('invalid_collection')
  return body.features
}

export async function surfaceReference(request, fetchImpl = fetch, clock = Date.now) {
  const params = new URL(request.url).searchParams
  const id = params.get('selection_id')
  const reply = (status, reason, observation = null) => Response.json({
    status: observation ? 'reference_only' : 'unavailable',
    source: 'kma_wis2_synop',
    selection_id: selectionPattern.test(id) ? id : null,
    official_available: false,
    authoritative: false,
    reason,
    observation,
  }, { status, headers: { 'cache-control': 'no-store' } })
  if (request.method !== 'GET') return reply(405, 'method_not_allowed')
  if (id !== null && !selectionPattern.test(id)) return reply(400, 'invalid_selection_id')
  const point = ['lon', 'lat'].map(key => params.get(key)?.trim() ? Number(params.get(key)) : NaN)
  if (!validPoint(...point)) return reply(400, 'invalid_coordinates')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4500)
  try {
    const stations = await readFeatures(collections + 'stations/items?f=json&limit=1000', fetchImpl, controller.signal, 3600)
    const station = nearestStation(stations, point)
    if (!station) return reply(200, 'no_nearby_synop_station')
    const url = new URL(collections + synop + '/items')
    url.search = new URLSearchParams({
      f: 'json', limit: '48', wigos_station_identifier: station.id, sortby: '-reportTime',
    })
    const rows = await readFeatures(url, fetchImpl, controller.signal, 60)
    const observation = latestObservation(rows, station, clock())
    if (!observation) return reply(200, 'no_fresh_matching_synop_report')
    // A SYNOP summary alone cannot prove gusts, current precipitation or a vertical profile.
    return reply(200, 'incomplete_flight_weather', observation)
  } catch {
    return reply(503, controller.signal.aborted ? 'synop_timeout' : 'synop_unavailable')
  } finally {
    clearTimeout(timer)
  }
}
