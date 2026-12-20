import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const context = vm.createContext({ window: {}, crypto: webcrypto });
for (const file of ['app-utils', 'app-corridor']) {
  vm.runInContext(await readFile(new URL(`../../js/${file}.js`, import.meta.url), 'utf8'), context);
}
const routes = (judgment, { missing = false, wrong = false, speed = 2 } = {}) =>
  context.window.AppCorridor.create({
    ...context.window.AppUtils,
    evaluateFlightLocally: async p => ({
      final_judgment: judgment, selection_id: p.selection_id, ews: speed, weather: { gust_speed: 3 },
      location: { lat: p.latitude, lon: wrong ? 0 : p.longitude }
    }),
    buildOperationalStageState: ({ evaluation, selectionId }) => ({
      status: evaluation.selection_id === selectionId ? 'verified' : 'hold',
      prerequisites: [], can_operate: evaluation.final_judgment === 'GO'
    })
  }).generateMultipleRoutes({
    start: { lat: 37.56, lon: 126.97 }, end: { lat: 37.57, lon: 126.99 },
    getCorridorMetrics: async pts => pts.slice(Number(missing)).map(() => ({}))
  });

for (const judgment of ['GO', 'RESTRICT', 'NO_GO']) {
  const result = await routes(judgment);
  assert.equal(result.length, 3);
  assert.ok(result.every(r => r.worstJudgment === judgment.replace('_', '-')));
  assert.equal(result.filter(r => r.recommended).length, Number(judgment === 'GO'));
}
for (const options of [{ missing: true }, { wrong: true }]) {
  assert.ok((await routes('GO', options)).every(r => !r.recommended && r.worstJudgment === 'HOLD' && r.totalSegments === 5));
}
assert.ok((await routes('GO', { speed: 16 })).every(r => !r.recommended));
console.log('Route decisions, sample counts and coordinate binding: PASS');
