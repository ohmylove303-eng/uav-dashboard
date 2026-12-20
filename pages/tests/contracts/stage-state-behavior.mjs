import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../../js/app-utils.js', import.meta.url), 'utf8');
const context = { window: {} };
vm.createContext(context);
vm.runInContext(source, context);

const { buildOperationalStageState } = context.window.AppUtils;
const selectionId = '11111111-1111-4111-8111-111111111111';
const officialInput = {
  selectionId,
  buildingEvidence: {
    official_available: true,
    height_m: 36,
    source: 'official_building_registry',
    source_chain: ['official_building_registry'],
    receipt: { kind: 'official_building_height', selection_id: selectionId }
  },
  canyonEvidence: {
    official_available: true,
    facade_gap_m: 18,
    source: 'official_canyon_width',
    source_chain: ['official_canyon_width'],
    receipt: {
      kind: 'official_canyon_width',
      selection_id: selectionId,
      target_geometry_receipt: true,
      opposing_geometry_receipt: true,
      road_geometry_receipt: true,
      road_crossing_verified: true
    }
  },
  weatherEvidence: {
    available: true,
    authoritative: true,
    stale_cache: false,
    source: 'kma_surface_observation',
    source_chain: ['kma_surface_observation']
  },
  evaluation: {
    selection_id: selectionId,
    correlation_id: 'backend-correlation-receipt',
    official_available: true,
    final_judgment: 'GO',
    urban_factors: { H: 36, W: 18, Fcanyon: 1.6 },
    source: 'backend', stale_cache: false, ews: 7.2,
    input_quality: { status: 'ready', missing_prerequisites: [], reasons: [] }
  }
};

const { evaluation } = officialInput;
officialInput.weatherEvidence.receipt = { kind: 'kma_weather_observation' };
for (const [key, evidence] of Object.entries({
  building_evidence: officialInput.buildingEvidence,
  canyon_evidence: officialInput.canyonEvidence,
  weather_evidence: officialInput.weatherEvidence
})) {
  const binding = { selection_id: selectionId, correlation_id: evaluation.correlation_id };
  Object.assign(evidence, binding, { status: 'official_verified', official_available: true });
  Object.assign(evidence.receipt, binding);
  evaluation[key] = evidence;
}

const verified = buildOperationalStageState(officialInput);
assert.equal(verified.status, 'verified');
assert.equal(verified.can_operate, true);
assert.equal(verified.stages.fcanyon.value, 1.6);
assert.equal(verified.prerequisites.length, 0);

const canyonHold = buildOperationalStageState({
  ...officialInput,
  canyonEvidence: {
    ...officialInput.canyonEvidence,
    official_available: false,
    receipt: null,
    reason: 'opposing_facade_unavailable'
  }
});
assert.equal(canyonHold.status, 'hold');
assert.equal(canyonHold.can_operate, false);
assert.equal(canyonHold.stages.canyon.status, 'hold');
assert.ok(canyonHold.prerequisites.some((item) => item.stage === 'canyon'));

const selectionMismatch = buildOperationalStageState({
  ...officialInput,
  selectionId: '22222222-2222-4222-8222-222222222222'
});
assert.equal(selectionMismatch.status, 'hold');
assert.equal(selectionMismatch.can_operate, false);
assert.equal(selectionMismatch.correlation_id, null);

for (const final_judgment of ['NO_GO','RESTRICT']) {
  const decision = buildOperationalStageState({ ...officialInput, evaluation: { ...evaluation, final_judgment } });
  assert.equal(decision.status, 'verified');
  assert.equal(decision.can_operate, false);
}
for (const mutate of [
  d => d.evaluation.input_quality.status = 'hold',
  d => d.evaluation.input_quality.missing_prerequisites.push('weather'),
  d => d.evaluation.stale_cache = true,
  d => d.evaluation.source = 'mock',
  d => d.evaluation.urban_factors.W = 999,
  d => d.evaluation.ews = null,
  d => d.evaluation.weather_evidence = null,
  d => d.weatherEvidence.receipt.correlation_id = 'other',
  d => d.canyonEvidence.selection_id = 'other',
  d => d.buildingEvidence.receipt.selection_id = 'other',
  d => d.evaluation.correlation_id = 'replayed'
]) {
  const input = structuredClone(officialInput);
  mutate(input);
  assert.equal(buildOperationalStageState(input).status, 'hold', String(mutate));
}
