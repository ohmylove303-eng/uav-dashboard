import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const context = { window: {} };
vm.runInNewContext(await readFile(new URL('../../js/app-utils.js', import.meta.url), 'utf8'), context);
const { selectedBuilding } = context.window.AppUtils;
const id = '11111111-1111-4111-8111-111111111111';
const bd = '1114010300100310000019224';
const ring = [[126.97,37.56],[126.98,37.56],[126.98,37.57],[126.97,37.56]];
const field = (value, property_key) => ({ value, property_key, source: 'molit_building_hub', status: 'official_verified' });
const site = {
  selection_id: id, status: 'official_verified', bd_mgt_sn: bd,
  official_registry_receipt: { kind: 'molit_building_hub_title', record_id: '123', bd_mgt_sn: bd },
  official_footprint_receipt: { kind: 'verified_building_footprint', point_inside: true, source_origin: 'vworld_wfs', geometry: ring },
  fields: { height_m: 53.5, floor_count: 13 },
  field_sources: { height_m: field(53.5, 'heit'), floor_count: field(13, 'grndFlrCnt') }
};
const base = { selection_id: id, available: true, official_available: true, stale_cache: false, official_geometry_receipt: true,
  official_footprint_available: true, official_selection_match: true, status: 'official_verified', building_selection: site };
const height = { ...base, source: 'official_building_height', estimated_height_m: 53.5, estimated_floors: 13,
  field_sources: { estimated_height_m: field(53.5, 'heit'), estimated_floors: field(13, 'grndFlrCnt') },
  receipt: { kind: 'official_building_height', geometry_receipt: true, selection_match: true } };
const footprint = { ...base, source_origin: 'vworld_wfs', geometry: ring, registry_status: 'official_verified',
  properties: { bd_mgt_sn: bd, height: '7', gro_flo_co: 6 }, cache_point_inside: true };
const select = (h, f) => selectedBuilding(h, f, { building: { height: 70, levels: 14 } }, id);
const valid = select(height, footprint);
assert.equal(valid.estimated_height_m, 53.5);
assert.equal(valid.estimated_floors, 13);
assert.equal(valid.verified_height_available, true);
const rejected = [
  [null, footprint], [{ ...height, official_available: false }, footprint],
  [height, { ...footprint, registry_status: 'unavailable', registry_reason: 'render_registry_unverified' }],
  [height, { ...footprint, selection_id: 'wrong' }], [{ ...height, stale_cache: true }, footprint],
  [{ ...height, estimated_height_m: 7 }, footprint], [height, { ...footprint, geometry: [] }],
  [{ ...height, receipt: null }, footprint],
  [height, { ...footprint, building_selection: { ...site, bd_mgt_sn: 'wrong' } }],
  [height, { ...footprint, building_selection: { ...site, official_registry_receipt: { ...site.official_registry_receipt, record_id: '124' } } }],
  [height, null], [null, null]
];
for (const args of rejected) {
  const b = select(...args);
  assert.equal(b.estimated_height_m, null);
  assert.equal(b.estimated_floors, null);
  assert.equal(b.verified_height_available, false);
  assert.equal(b.isMeasured, false);
  assert.equal(b.verified_height_receipt, null);
}
console.log('Verified registry and ' + rejected.length + ' unavailable or conflicting cases passed');

const { getOfficialBuilding3DReceiptState } = context.window.AppUtils;
const bound = { selection_id: id, bd_mgt_sn: bd, geometry_hash: 'a'.repeat(64), source_origin: 'vworld_wfs' };
const polygon = { ...footprint, geometry_receipt: { ...bound, kind: 'official_building_geometry' } };
const measured = { ...height, receipt: { ...height.receipt, ...bound, record_id: '123', source: 'molit_building_hub', height_m: 53.5 } };
const read3d = (h, f, click = {}) => getOfficialBuilding3DReceiptState({
  ...selectedBuilding(h, f, click, id), geometry: f.geometry
});
assert.equal(read3d(measured, polygon).fallback_eligible, true);
assert.equal(read3d(measured, polygon).height_m, 53.5);
assert.equal(read3d(measured, polygon, { selection_kind: 'road' }).fallback_eligible, false);
for (const invalid of [{geometry_hash: 'b'.repeat(64)}, {record_id: '456'}, {height_m: 7},
                       {source: 'official_floor_count_derived'}, {selection_id: 'wrong'}, {bd_mgt_sn: 'wrong'}]) {
  assert.equal(read3d({ ...measured, receipt: { ...measured.receipt, ...invalid } }, polygon).fallback_eligible, false);
}
assert.equal(read3d(height, polygon).fallback_eligible, false);
assert.equal(read3d(measured, footprint).fallback_eligible, false);
assert.equal(read3d({ ...measured, height_estimated_from_official_floors: true }, polygon).fallback_eligible, false);
assert.equal(read3d(measured, {...polygon, geometry: ring.slice(1)}).fallback_eligible, false);
console.log('3D requires matching shape, registry, height and selected building');

const { evaluatedMeasurements } = context.window.AppUtils;
const registry = { ...site.official_registry_receipt, selection_id: id };
const evidence = {
  selection_id: id, official_available: true, height_receipt_complete: true, height_is_floor_derived: false,
  height_m: 53.5, receipt: { ...height.receipt, selection_id: id, registry_receipt: registry }
};
const assessment = {
  selection_id: id, stale_cache: false, building_evidence: evidence,
  building_selection: { ...site, official_registry_receipt: registry,
    official_footprint_receipt: { ...site.official_footprint_receipt, selection_id: id } },
  canyon_evidence: { selection_id: id, official_available: true, facade_gap_m: 18, receipt: {
    kind: 'official_canyon_width', selection_id: id, target_geometry_receipt: true, opposing_geometry_receipt: true,
    road_geometry_receipt: true, road_crossing_verified: true
  } }
};
const numbers = evaluatedMeasurements(assessment, id, valid);
assert.equal(numbers.height, 53.5);
assert.equal(numbers.gap, 18);
assert.equal(numbers.sameBuilding, true);
const noLookup = evaluatedMeasurements(assessment, id, null);
assert.equal(noLookup.height, 53.5);
assert.equal(noLookup.sameBuilding, false);
const unavailable = evaluatedMeasurements({ ...assessment, building_evidence: { official_available: false },
  canyon_evidence: { official_available: false } }, id, valid);
assert.equal(unavailable.height, null);
assert.equal(unavailable.gap, null);
assert.equal(unavailable.sameBuilding, false);
assert.equal(evaluatedMeasurements(assessment, 'other', valid).height, null);
assert.equal(evaluatedMeasurements({ ...assessment, stale_cache: true }, id, valid).height, null);
assert.equal(evaluatedMeasurements(assessment, id, { ...valid, building_selection: { ...site, bd_mgt_sn: 'another' } }).height, null);
assert.equal(evaluatedMeasurements({ ...assessment, canyon_evidence: { ...assessment.canyon_evidence, receipt: {} } }, id, valid).gap, null);
assert.equal(evaluatedMeasurements({ ...assessment, building_evidence: { ...evidence, height_is_floor_derived: true } }, id, valid).height, null);
console.log('Evaluation measurements are independent of form edits and prior lookups');
