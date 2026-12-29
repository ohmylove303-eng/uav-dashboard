import test from 'node:test'
import assert from 'node:assert/strict'
import {
    selectionAt, selectionQuery, evaluationBody, matchesEvaluation,
    verifiedBuilding, selectedSite, displayWeather, formatNumber, stationWindRows, stationProfileNotes,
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

test('지도 윤곽과 대장 수치가 동일한 선택에 속하며 판정이 실패하면 이전 조회를 재사용하지 않는다', () => {
    const place = selectionAt(37.5, 127)
    const selection_id = place.selection_id
    const shape = { kind: 'verified_building_footprint', point_inside: true,
        geometry: [[126.9, 37.4], [127.1, 37.4], [127, 37.7], [126.9, 37.4]] }
    const site = { selection_id, status: 'official_verified', bd_mgt_sn: 'same',
        fields: { building_name: '대장 이름', height_m: 42.5, floor_count: 12 },
        official_footprint_receipt: shape, official_registry_receipt: {
            record_id: '345', kind: 'molit_building_hub_title', bd_mgt_sn: 'same',
        } }
    const data = { selection_id, estimated_height_m: 42.5, official_available: true, building_selection: site }
    const evaluation = { selection_id, building_selection: site,
        building_evidence: { selection_id, official_available: true, height_m: 42.5 } }
    assert.deepEqual(selectedSite(place, data, null).ring[0], [37.4, 126.9])
    assert.equal(selectedSite(place, null, evaluation).floor_count, 12)
    assert.equal(selectedSite(place, data, { ...evaluation, building_evidence: null }), null)
    assert.equal(selectedSite(place, data, { ...evaluation, selection_id: 'old' }), null)
    assert.equal(selectedSite(place, { ...data, estimated_height_m: 45 }, null), null)
    assert.equal(selectedSite(place, { ...data, building_selection: { ...site, bd_mgt_sn: 'other' } }, null), null)
    assert.equal(selectedSite(place, { ...data, building_selection: {
        ...site, official_footprint_receipt: { ...shape, point_inside: false },
    } }, null), null)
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

test('기상청 매분 관측표의 방위는 원문으로 사용하고 15분 뒤 표시를 중단한다', () => {
    const place = selectionAt(37.5, 127)
    const now = Date.now()
    const report = { selection_id: place.selection_id, official_available: false,
        weather: { visibility: 10, precipitation_prob: 0, gust_speed: 8 },
        reference_observation: { source: 'kma_minute_table', observed_at_utc: new Date(now).toISOString(),
            wind_speed_mps: 2.8, wind_direction_label: '서북서', station_name: '서울', distance_km: 1.2 } }
    const shown = displayWeather(report, place, now)
    assert.equal(shown.direction_label, '서북서')
    assert.equal(shown.wind_speed, 2.8)
    assert.equal(shown.visibility, undefined)
    assert.equal(shown.gust_speed, undefined)
    assert.equal(displayWeather(report, place, now + 900000).unavailable, true)
})

test('ASOS 결측을 중복 없이 표시하고 관측값을 판정 근거로 승격하지 않는다', () => {
    const place = selectionAt(37.5662952, 126.9779451)
    const now = Date.now()
    const shown = displayWeather({
        selection_id: place.selection_id, official_available: false,
        weather: { missing_fields: ['VS', 'GST_WS', 'VS', 'toString', 'unknown'] },
        reference_observation: { source: 'kma_asos_hourly', observed_at_utc: new Date(now).toISOString(),
            wind_speed_mps: 1.3, wind_direction_deg: 50, station_name: '서울', distance_km: 1.18 },
    }, place, now)
    assert.equal(shown.reference, true)
    assert.equal(shown.asos, true)
    assert.equal(shown.gaps, '시정·돌풍속')
    assert.equal(shown.gust_speed, undefined)
})

test('같은 시각과 지점의 상층 자료만 참고용으로 표시하고, 결측과 0을 구분한다', () => {
    const station = { station_id: 102, observed_at_utc: '202612210000', reference_only: true, stale_cache: false }
    const row = { ...station, height_m: 80, height_field: 'HT', qc: 1, source: 'kma_wind_profiler',
        wind_speed_mps: 0, wind_direction_deg: 0 }
    const report = { source: 'backend', wind_profiler_profile: station, profile_layers: [row] }
    const displayed = stationWindRows(report)
    assert.equal(displayed.length, 1)
    assert.equal(displayed[0].wind_speed_mps, 0)
    assert.equal(displayed[0].pressure_hpa, undefined)
    assert.match(displayed[0].caption, /2026-12-21 00:00 UTC/)
    assert.equal(stationWindRows({ selected_layer: row, layer_winds: { '20m': 3 } }).length, 0)
    for (const bad of [{ height_m: 201 }, { wind_speed_mps: null }, { station_id: 110 },
        { observed_at_utc: '202612210010' }, { reference_only: false }, { qc: 0 }, { qc: 2 }, { qc: 3 }, { qc: 4 }, { source: 'frontend_reference' }]) {
        assert.equal(stationWindRows({ ...report, profile_layers: [{ ...row, ...bad }] }).length, 0)
    }
    assert.equal(stationWindRows({ ...report, wind_profiler_profile: { ...station, stale_cache: true } }).length, 0)
})

test('Profile summary keeps the true range when no low wind layer was measured', () => {
    const stationData = { source: 'backend', profile_layers: [], wind_profiler_profile: {
        station_id: 47110, station_name: '김포', observed_at_utc: '202612221320', reference_only: true,
        stale_cache: false, layer_count: 36, min_height_m: 250, max_height_m: 2000, distance_km: 15.9,
    } }
    assert.deepEqual([...stationProfileNotes(stationData)], ['연직바람 · 김포 · 15.9 km · 2026-12-22 13:20 UTC · 36개 층 (250~2000 m)'])
    assert.equal(stationWindRows(stationData).length, 0)
    for (const invalid of [{ stale_cache: true }, { reference_only: false }, { min_height_m: -3 },
        { observed_at_utc: 'unknown' }, { max_height_m: 100 }, { layer_count: 0 }]) {
        assert.equal(stationProfileNotes({ ...stationData, wind_profiler_profile: { ...stationData.wind_profiler_profile, ...invalid } }).length, 0)
    }
    assert.equal(stationProfileNotes({ ...stationData, source: 'fallback' }).length, 0)
})

test('정시 자료 대기 중 같은 관측소의 완전한 60분 돌풍만 참고값으로 표시한다', () => {
    const place = selectionAt(37.5, 127)
    const now = Date.now()
    const end = new Date(now).toISOString()
    const gust = { source: 'kma_aws_wss', station_id: 108, speed_mps: 6.2, sample_count: 60,
        end_utc: end, peak_utc: end, status: 'verified' }
    const show = patch => displayWeather({ selection_id: place.selection_id, official_available: false,
        reference_observation: { source: 'kma_minute_table', observed_at_utc: end, station_id: '108',
            wind_speed_mps: 1.8, wind_direction_label: '동', distance_km: 1.2, station_name: '서울',
            gust_observation: { ...gust, ...patch } } }, place, now)
    assert.equal(show({}).reference, true)
    assert.equal(show({}).gust_speed, 6.2)
    for (const bad of [{ end_utc: '' }, { station_id: 109 }, { sample_count: 59 }, { speed_mps: -1 }]) {
        assert.equal(show(bad).gust_speed, undefined)
    }
})

test('API 시간 초과 때 날씨누리의 같은 WMO 지점 돌풍만 참고용으로 보여준다', () => {
    const place = selectionAt(37.5, 127)
    const now = Date.now()
    const end = new Date(now).toISOString()
    const show = station_id => displayWeather({ selection_id: place.selection_id, official_available: false,
        reference_observation: { station_id, observed_at_utc: end, wind_speed_mps: 1.9,
            wind_direction_deg: 301, distance_km: 1.2, station_name: 'SEOUL',
            gust_observation: { source: 'kma_aws_public_wss', status: 'reference_only', station_id: 108,
                speed_mps: 4.5, sample_count: 60, end_utc: end, peak_utc: end } } }, place, now)
    assert.equal(show('0-20000-0-47108').gust_speed, 4.5)
    assert.equal(show('0-20000-0-47108').reference, true)
    assert.equal(show('0-20000-0-47112').gust_speed, undefined)
})
