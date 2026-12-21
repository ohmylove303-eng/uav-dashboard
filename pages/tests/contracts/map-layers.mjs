import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const context = { window: {} };
vm.runInNewContext(await readFile(new URL('../../js/app-utils.js', import.meta.url), 'utf8'), context);
const { referenceLayers, mapLayerSource, weatherGaps } = context.window.AppUtils;
const groups = referenceLayers();
const ids = new Set();
for (const [key, layers] of Object.entries(groups)) {
  for (const layer of layers) {
    assert.equal(layer.layout.visibility, 'none');
    assert(!ids.has(layer.id));
    ids.add(layer.id);
    assert.equal(layer.source, key === 'building_names' ? 'analyzed-building-target' : 'reference-map');
  }
  assert.equal(mapLayerSource(key, '2d', 'available', false, '서울시청', 'osm'), 'available');
  assert.equal(mapLayerSource(key, '3d', 'available', true, '서울시청', 'osm'), 'native-shared');
  for (const mode of ['2d', '3d']) {
    for (const tiles of ['checking', 'osm', 'tile-error']) {
      assert.equal(mapLayerSource(key, mode, 'unavailable', false, '', tiles),
        key === 'building_names' ? 'no-name' : tiles);
      assert.equal(mapLayerSource(key, mode, 'unavailable', false, '서울시청', tiles),
        key === 'building_names' ? 'registry' : tiles);
    }
  }
}
assert.deepEqual([...groups.building_names[0].layout['text-field']], ['get', 'registryName']);
assert.equal(ids.size, 6);
assert.equal(weatherGaps(['VS', 'GST_WS', 'VS', 'toString', 'unknown']), '시정·돌풍속');
assert.equal(weatherGaps(null), '');
console.log('Reference map layers and missing weather fields verified.');
