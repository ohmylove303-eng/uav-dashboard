import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const context = { window: {} }
vm.runInNewContext(await readFile(new URL('../../js/app-utils.js', import.meta.url), 'utf8'), context)
const { stationWindRows } = context.window.AppUtils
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
