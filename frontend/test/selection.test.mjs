import test from 'node:test'
import assert from 'node:assert/strict'
import {
    selectionAt, selectionQuery, evaluationBody, matchesEvaluation,
    verifiedBuilding, displayWeather, formatNumber,
} from '../src/selection.js'

test('같은 지점도 새로 선택하면 새 번호를 발급하고 조회와 판정에 같은 번호를 보낸다', () => {
    const place = selectionAt(37.5662952, 126.9779451)
    const query = new URLSearchParams(selectionQuery(place))
    assert.notEqual(place.selection_id, selectionAt(place.lat, place.lon).selection_id)
    assert.match(place.selection_id, /^[0-9a-f-]{36}$/)
    const body = evaluationBody(place, { mission_altitude: 30, building_height: 25, street_width: 15,
        wind_speed: 5, selection_id: 'untrusted', correlation_id: 'untrusted' })
    assert.equal(query.get('selection_id'), place.selection_id)
    assert.equal(body.selection_id, query.get('selection_id'))
    assert.equal(body.latitude, Number(query.get('lat')))
    assert.equal(body.longitude, Number(query.get('lon')))
    assert.equal(body.mission_altitude, 30)
    for (const key of ['correlation_id', 'wind_speed', 'building_height', 'street_width']) {
        assert.equal(key in body, false)
    }
})

test('선택 번호 또는 좌표가 다른 판정과 근거 없는 운용 가능 판정을 거부한다', () => {
    const place = selectionAt(37.5, 127)
    const result = { selection_id: place.selection_id, location: { lat: 37.5, lon: 127 },
        final_judgment: 'HOLD', official_available: false, source: 'backend' }
    assert.equal(matchesEvaluation(result, place), true)
    assert.equal(matchesEvaluation({ ...result, selection_id: 'old' }, place), false)
    assert.equal(matchesEvaluation({ ...result, location: { lat: 37, lon: 127 } }, place), false)
    assert.equal(matchesEvaluation({ ...result, final_judgment: 'GO' }, place), false)
    assert.equal(matchesEvaluation({ ...result, official_available: true, final_judgment: 'GO',
        correlation_id: 'server-snapshot', stale_cache: false }, place), true)
})

test('미확인 건물과 누락 수치는 0으로 표시하지 않는다', () => {
    const place = selectionAt(37.5, 127)
    const b = { selection_id: place.selection_id, estimated_height_m: 50, official_available: true,
        building_selection: { status: 'official_verified', selection_id: place.selection_id } }
    assert.equal(verifiedBuilding(b, place), true)
    assert.equal(verifiedBuilding({ ...b, official_available: false }, place), false)
    assert.equal(verifiedBuilding({ ...b, estimated_height_m: null }, place), false)
    assert.equal(verifiedBuilding({ ...b, building_selection: { ...b.building_selection, selection_id: 'old' } }, place), false)
    assert.equal(formatNumber(null), '—')
    assert.equal(formatNumber(''), '—')
    assert.equal(formatNumber(0), '0.0')
})

test('자료 없음 응답에 들어 있는 기본값은 버리고 유효한 관측소 자료만 참고용으로 구분한다', () => {
    const place = selectionAt(37.5, 127)
    const now = Date.now()
    const unavailable = { selection_id: place.selection_id, official_available: false,
        reason: 'surface_weather_unconfigured', weather: { wind_speed: 5, gust_speed: 8, temperature: 20 } }
    assert.equal(displayWeather(unavailable, place, now).wind_speed, undefined)
    const report = { ...unavailable, reference_observation: { observed_at_utc: new Date(now - 1000).toISOString(),
        wind_speed_mps: 3.1, wind_direction_deg: 325, station_name: 'SEOUL', distance_km: 1.21 } }
    const shown = displayWeather(report, place, now)
    assert.equal(shown.reference, true)
    assert.equal(shown.wind_speed, 3.1)
    assert.equal(shown.gust_speed, undefined)
    assert.equal(shown.temperature, undefined)
    assert.equal(displayWeather(report, place, now + 3600000).wind_speed, undefined)
    assert.equal(displayWeather(report, selectionAt(37.5, 127), now), null)
})
