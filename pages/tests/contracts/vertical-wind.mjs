import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const context = { window: {} }
vm.runInNewContext(await readFile(new URL('../../js/app-utils.js', import.meta.url), 'utf8'), context)
const { stationWindRows, stationProfileNotes } = context.window.AppUtils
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
