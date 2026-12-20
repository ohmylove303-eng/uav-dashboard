import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [indexSource, corridorSource, utilsSource] = await Promise.all([
  readFile(new URL('../../index.html', import.meta.url), 'utf8'),
  readFile(new URL('../../js/app-corridor.js', import.meta.url), 'utf8'),
  readFile(new URL('../../js/app-utils.js', import.meta.url), 'utf8')
]);

assert.match(
  indexSource,
  /selection_id:\s*lastSelectionMetaRef\.current\?\.selection_id/,
  'flight evaluation must carry the current building selection_id'
);

for (const forbidden of [
  /Surface:<\/span>\s*<span[^>]*>ASPHALT/i,
  /Lanes:<\/span>\s*<span[^>]*>4 Lanes/i,
  /Traffic:<\/span>\s*<span[^>]*>MODERATE/i,
  /FLIGHT SIMULATION ACTIVE/i,
  /Math\.max\(6,\s*bldgH\s*\|\|\s*6\)/,
  /Math\.max\(6,\s*streetW\s*\|\|\s*10\)/
]) {
  assert.doesNotMatch(`${indexSource}\n${corridorSource}`, forbidden, `forbidden synthetic operation value: ${forbidden}`);
}

assert.match(utilsSource, /const buildOperationalStageState\s*=/, 'shared stage projector must exist');
assert.match(corridorSource, /selection_id:\s*selectionId/, 'every corridor sample must carry a selection_id');
assert.match(corridorSource, /analysisStatus:\s*routeVerified\s*\?\s*'verified'\s*:\s*'hold'/, 'corridor must expose verified/hold state');

console.log('stage-state source contract: PASS');
