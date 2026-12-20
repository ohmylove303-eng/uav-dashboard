import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const context = vm.createContext({ window: {} });
vm.runInContext(await readFile(new URL('../../js/app-utils.js', import.meta.url), 'utf8'), context);
const evaluation = JSON.parse(readFileSync(0, 'utf8'));
const project = () => context.window.AppUtils.buildOperationalStageState({
  evaluation, selectionId: evaluation.selection_id, buildingEvidence: evaluation.building_evidence,
  canyonEvidence: evaluation.canyon_evidence, weatherEvidence: evaluation.weather_evidence
});
assert.equal(project().status, 'verified');
assert.equal(project().can_operate, evaluation.final_judgment === 'GO');
evaluation.canyon_evidence.receipt.correlation_id = 'different-response';
assert.equal(project().status, 'hold');
console.log('FastAPI → Pages response contract: PASS');
