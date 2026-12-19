import assert from 'node:assert/strict'
import test from 'node:test'
import { surfaceReference } from '../src/surface-reference.mjs'

const now = Date.parse('2026-12-18T12:22:00Z')
const reportTime = '2026-12-18T12:00:00Z'
const wigos = '0-20000-0-47108'
const geometry = { type: 'Point', coordinates: [126.9658, 37.57142] }
const station = {
  id: wigos, geometry,
  properties: {
    name: 'SEOUL', status: 'operational', facility_type: 'landFixed', territory_name: 'KOR',
    wigos_station_identifier: wigos, topics: ['origin/a/wis2/kr-kma/data/core/weather/surface-based-observations/synop'],
  },
}
const referenceUrl = 'https://staging.test/api/kma/surface-reference?lat=37.5662952&lon=126.9779451'
const id = '3ceb5910-1e8d-408c-8851-5ad792e78ffb'
const collection = (features) => Response.json({ type: 'FeatureCollection', features, numberMatched: features.length })
function sample() {
  return [
    ['wind_speed', 1.4, 'm/s'], ['wind_direction', 352, 'deg'],
    ['horizontal_visibility', 1890, 'm'], ['air_temperature', -1.5, 'Celsius'],
  ].map(([name, value, units]) => ({
    geometry,
    properties: {
      name, value, units, wigos_station_identifier: wigos, reportId: wigos + '-202612181200', reportTime,
      phenomenonTime: name.startsWith('wind_') ? '2026-12-18T11:50:00Z/' + reportTime : reportTime,
    },
  }))
}

async function probe({ url = referenceUrl, features = sample(), stations = [station], time = now, fail = null } = {}) {
  const calls = []
  const fetchImpl = async (input, init) => {
    const target = new URL(input)
    calls.push({ target, init })
    if (fail) throw fail
    return collection(target.pathname.endsWith('/stations/items') ? stations : features)
  }
  const response = await surfaceReference(new Request(url, {
    headers: { authorization: 'Bearer never-forward', cookie: 'secret' },
  }), fetchImpl, () => time)
  return { body: await response.json(), status: response.status, calls }
}

test('selects the nearest operational SYNOP station and returns only observed reference fields', async () => {
  const other = structuredClone(station)
  other.id = other.properties.wigos_station_identifier = '0-20000-0-47112'
  other.geometry.coordinates = [126.625, 37.478]
  const { body, status, calls } = await probe({ url: referenceUrl + '&selection_id=' + id, stations: [other, station] })
  assert.equal(status, 200)
  assert.equal(body.status, 'reference_only')
  assert.equal(body.selection_id, id)
  assert.equal(body.official_available, false)
  assert.equal(body.authoritative, false)
  assert.equal(body.observation.station_id, wigos)
  assert.equal(body.observation.observed_at_utc, reportTime)
  assert.equal(body.observation.wind_speed_mps, 1.4)
  assert.equal(body.observation.wind_direction_deg, 352)
  assert.equal(body.observation.visibility_km, 1.89)
  assert.equal(body.observation.temperature_c, -1.5)
  assert.ok(body.observation.distance_km > 1 && body.observation.distance_km < 2)
  assert.equal(body.receipt, undefined)
  assert.equal(body.observation.gust_speed, undefined)
  assert.equal(body.observation.precipitation_prob, undefined)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].target.searchParams.get('wigos_station_identifier'), wigos)
  for (const { target, init } of calls) {
    assert.equal(target.origin, 'https://wis2box.kma.go.kr')
    assert.equal(init.redirect, 'manual')
    assert.doesNotMatch(target.href + JSON.stringify(init), /never-forward|secret|37\.5662952|126\.9779451|selection_id/)
  }
})

test('never joins wind, time or position from another report, or trusts absent/incorrect units', async () => {
  for (const tamper of [
    f => { f[0].properties.reportId = 'another-report' },
    f => { f[0].properties.wigos_station_identifier = '0-20000-0-47112' },
    f => { f[0].geometry.coordinates = [126.625, 37.478] },
    f => { f[1].properties.phenomenonTime = '2026-12-18T10:00:00Z' },
    f => { f[0].properties.value = -99 },
    f => { f[0].properties.units = 'km/h' },
    f => { f[0].properties.value = null },
    f => { f.push({ ...f[0], properties: { ...f[0].properties, value: 12 } }) },
    f => { f.shift() },
  ]) {
    const features = structuredClone(sample())
    tamper(features)
    const { body } = await probe({ features })
    assert.equal(body.official_available, false)
    assert.equal(body.observation, null)
  }
})

test('rejects expired, future and geographically irrelevant observations', async () => {
  for (const options of [{ time: now + 3600000 }, { time: now - 3600000 }, { url: referenceUrl.replace('37.5662952', '34.1') }]) {
    const { body } = await probe(options)
    assert.equal(body.observation, null)
    assert.equal(body.authoritative, false)
  }
})

test('rejects invalid coordinates and selection identity before making requests', async () => {
  for (const query of ['lat=&lon=127', 'lat=126&lon=37', 'lat=37', 'lat=37&lon=127&selection_id=bad']) {
    const { status, calls } = await probe({ url: 'https://staging.test/api/kma/surface-reference?' + query })
    assert.equal(status, 400)
    assert.equal(calls.length, 0)
  }
})

test('does not expose upstream error bodies and refuses stations without operational SYNOP data', async () => {
  const { body, status } = await probe({ fail: new Error('secret') })
  assert.equal(status, 503)
  assert.doesNotMatch(JSON.stringify(body), /secret/)
  for (const props of [{ topics: [] }, { status: 'inactive' }, { facility_type: 'buoy' }]) {
    const invalid = { ...station, properties: { ...station.properties, ...props } }
    const { body: result, calls } = await probe({ stations: [invalid] })
    assert.equal(calls.length, 1)
    assert.equal(result.observation, null)
  }
})

test('does not follow provider redirects or reflect their URLs', async () => {
  const reply = await surfaceReference(new Request(referenceUrl),
    async () => Response.redirect('https://other.example/?secret=not-for-the-browser'))
  assert.equal(reply.status, 503)
  assert.doesNotMatch(await reply.text(), /secret|other\.example/)
})
