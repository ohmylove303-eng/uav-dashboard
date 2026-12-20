import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(currentDir, '..', '..');
const artifactsDir = path.join(currentDir, 'artifacts');
const requiredPaths = {
  commonSchema: path.join(currentDir, 'schemas', 'common-evidence.schema.json'),
  buildingSchema: path.join(currentDir, 'schemas', 'building-selection-evidence.schema.json'),
  roadSchema: path.join(currentDir, 'schemas', 'road-width-evidence.schema.json'),
  weatherSchema: path.join(currentDir, 'schemas', 'weather-evidence.schema.json'),
  urbanSchema: path.join(currentDir, 'schemas', 'urban-input-quality.schema.json'),
  evaluationSchema: path.join(currentDir, 'schemas', 'evaluation-evidence.schema.json'),
  fixtures: path.join(currentDir, 'fixtures', 'evidence-fixtures.json')
};
const localOfficialCachePath = path.join(repoRoot, 'official-footprint-cache.json');
const allowedEvidenceStatuses = ['official_verified', 'estimated', 'unverified_cache', 'unavailable'];

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const relativeToRepo = (absolutePath) => path.relative(repoRoot, absolutePath);
const loadJson = async (absolutePath) => JSON.parse(await readFile(absolutePath, 'utf8'));
const loadOptionalOfficialCache = async () => {
  try {
    const entries = await loadJson(localOfficialCachePath);
    assert(Array.isArray(entries), 'official-footprint-cache.json must be a JSON array when present.');
    return { entries, source: 'local_cache' };
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return { entries: [], source: 'cache_absent' };
  }
};
const assert = (condition, message) => {
  if (!condition) {
    throw new Error(message);
  }
};

const missingPaths = [];

for (const requiredPath of Object.values(requiredPaths)) {
  try {
    await access(requiredPath);
  } catch {
    missingPaths.push(path.relative(process.cwd(), requiredPath));
  }
}

if (missingPaths.length > 0) {
  console.error('Missing evidence harness artifacts:');
  for (const missingPath of missingPaths) {
    console.error(`- ${missingPath}`);
  }
  process.exit(1);
}

const commonSchema = await loadJson(requiredPaths.commonSchema);
const buildingSchema = await loadJson(requiredPaths.buildingSchema);
const roadSchema = await loadJson(requiredPaths.roadSchema);
const weatherSchema = await loadJson(requiredPaths.weatherSchema);
const urbanSchema = await loadJson(requiredPaths.urbanSchema);
const evaluationSchema = await loadJson(requiredPaths.evaluationSchema);
const fixturesDocument = await loadJson(requiredPaths.fixtures);
const { entries: localOfficialCache, source: localOfficialCacheSource } = await loadOptionalOfficialCache();

const ajv = new Ajv2020({
  allErrors: true,
  strict: true,
  formats: {
    'date-time': true
  }
});

for (const schema of [commonSchema, buildingSchema, roadSchema, weatherSchema, urbanSchema, evaluationSchema]) {
  ajv.addSchema(schema);
}

const validateBuilding = ajv.getSchema(buildingSchema.$id);
const validateRoad = ajv.getSchema(roadSchema.$id);
const validateWeather = ajv.getSchema(weatherSchema.$id);
const validateUrban = ajv.getSchema(urbanSchema.$id);
const validateEvaluation = ajv.getSchema(evaluationSchema.$id);

assert(validateBuilding, 'BuildingSelectionEvidence validator is unavailable.');
assert(validateRoad, 'RoadWidthEvidence validator is unavailable.');
assert(validateWeather, 'WeatherEvidence validator is unavailable.');
assert(validateUrban, 'UrbanInputQuality validator is unavailable.');
assert(validateEvaluation, 'EvaluationEvidence validator is unavailable.');

const validateWithSchema = (validator, value, label) => {
  const valid = validator(value);
  if (!valid) {
    throw new Error(`${label} schema validation failed: ${ajv.errorsText(validator.errors, { separator: '; ' })}`);
  }
};

const assertIsoTimestamp = (value, label) => {
  assert(!Number.isNaN(Date.parse(value)), `${label} must be an ISO-8601 timestamp.`);
};

const assertProvenance = (provenance, status, label) => {
  assertIsoTimestamp(provenance.observed_at, `${label}.provenance.observed_at`);
  assert(Array.isArray(provenance.source_chain) && provenance.source_chain.length > 0, `${label}.provenance.source_chain must be non-empty.`);

  if (status === 'official_verified') {
    assert(provenance.upstream_receipt !== null, `${label} official_verified fixtures must retain an upstream_receipt.`);
    assert(provenance.cache_reference === null, `${label} official_verified fixtures must not use a cache_reference.`);
    assert(provenance.unavailability_reason === null, `${label} official_verified fixtures must not carry an unavailability_reason.`);
    assertIsoTimestamp(provenance.upstream_receipt.retained_at, `${label}.provenance.upstream_receipt.retained_at`);
    assertIsoTimestamp(provenance.upstream_receipt.validated_at, `${label}.provenance.upstream_receipt.validated_at`);
  }

  if (status === 'estimated') {
    assert(provenance.upstream_receipt === null, `${label} estimated fixtures must not carry an upstream_receipt.`);
    assert(provenance.cache_reference === null, `${label} estimated fixtures must not carry a cache_reference.`);
    assert(provenance.unavailability_reason === null, `${label} estimated fixtures must not carry an unavailability_reason.`);
  }

  if (status === 'unverified_cache') {
    assert(provenance.upstream_receipt === null, `${label} unverified_cache fixtures must not carry an upstream_receipt.`);
    assert(provenance.cache_reference !== null, `${label} unverified_cache fixtures must retain a cache_reference.`);
    assert(provenance.unavailability_reason === null, `${label} unverified_cache fixtures must not carry an unavailability_reason.`);
    assertIsoTimestamp(provenance.cache_reference.captured_at, `${label}.provenance.cache_reference.captured_at`);
  }

  if (status === 'unavailable') {
    assert(provenance.upstream_receipt === null, `${label} unavailable fixtures must not carry an upstream_receipt.`);
    assert(provenance.cache_reference === null, `${label} unavailable fixtures must not carry a cache_reference.`);
    assert(typeof provenance.unavailability_reason === 'string' && provenance.unavailability_reason.length > 0, `${label} unavailable fixtures must carry an unavailability_reason.`);
  }
};

const assertBuildingEvidence = (building, label) => {
  validateWithSchema(validateBuilding, building, label);
  assertProvenance(building.provenance, building.status, label);

  if (building.status === 'official_verified') {
    assert(building.official_footprint_available === true, `${label} official_verified fixtures must mark official_footprint_available=true.`);
    assert(typeof building.display_name === 'string' && building.display_name.length > 0, `${label} official_verified fixtures must carry display_name.`);
    assert(typeof building.building_name === 'string' && building.building_name.length > 0, `${label} official_verified fixtures must carry building_name.`);
    assert(Array.isArray(building.geometry) && building.geometry.length >= 4, `${label} official_verified fixtures must carry a geometry polygon.`);
  }

  if (building.status === 'estimated') {
    assert(building.official_footprint_available === false, `${label} estimated fixtures must not mark official_footprint_available.`);
    assert(Array.isArray(building.geometry) && building.geometry.length >= 4, `${label} estimated fixtures should still carry their estimated geometry.`);
  }

  if (building.status === 'unverified_cache') {
    assert(building.official_footprint_available === false, `${label} unverified_cache fixtures must not mark official_footprint_available.`);
    assert(Array.isArray(building.geometry) && building.geometry.length >= 4, `${label} unverified_cache fixtures should carry cached geometry.`);
  }

  if (building.status === 'unavailable') {
    assert(building.official_footprint_available === false, `${label} unavailable fixtures must not mark official_footprint_available.`);
    assert(building.display_name === null, `${label} unavailable fixtures must not expose a display_name.`);
    assert(building.building_name === null, `${label} unavailable fixtures must not expose a building_name.`);
    assert(building.geometry === null, `${label} unavailable fixtures must not expose geometry.`);
  }
};

const assertRoadEvidence = (road, label) => {
  validateWithSchema(validateRoad, road, label);
  assertProvenance(road.provenance, road.status, label);

  if (road.status === 'official_verified') {
    assert(road.official_available === true, `${label} official_verified fixtures must mark official_available=true.`);
    assert(typeof road.width_m === 'number' && road.width_m > 0, `${label} official_verified fixtures must carry width_m.`);
    assert(Number.isInteger(road.lane_count) && road.lane_count > 0, `${label} official_verified fixtures must carry lane_count.`);
  }

  if (road.status === 'estimated' || road.status === 'unverified_cache') {
    assert(road.official_available === false, `${label} ${road.status} fixtures must not mark official_available.`);
    assert(typeof road.width_m === 'number' && road.width_m > 0, `${label} ${road.status} fixtures must carry width_m.`);
    assert(Number.isInteger(road.lane_count) && road.lane_count > 0, `${label} ${road.status} fixtures must carry lane_count.`);
  }

  if (road.status === 'unavailable') {
    assert(road.official_available === false, `${label} unavailable fixtures must not mark official_available.`);
    assert(road.width_m === null, `${label} unavailable fixtures must not expose width_m.`);
    assert(road.lane_count === null, `${label} unavailable fixtures must not expose lane_count.`);
    assert(road.road_name === null, `${label} unavailable fixtures must not expose road_name.`);
  }
};

const assertWeatherEvidence = (weather, label) => {
  validateWithSchema(validateWeather, weather, label);
  assertProvenance(weather.provenance, weather.status, label);

  if (weather.status === 'official_verified') {
    assert(weather.authoritative === true, `${label} official_verified fixtures must be authoritative.`);
    assert(typeof weather.wind_speed_mps === 'number', `${label} official_verified fixtures must carry wind_speed_mps.`);
    assert(typeof weather.wind_direction_deg === 'number', `${label} official_verified fixtures must carry wind_direction_deg.`);
    assert(typeof weather.temperature_c === 'number', `${label} official_verified fixtures must carry temperature_c.`);
  }

  if (weather.status === 'estimated' || weather.status === 'unverified_cache') {
    assert(weather.authoritative === false, `${label} ${weather.status} fixtures must not be authoritative.`);
    assert(typeof weather.wind_speed_mps === 'number', `${label} ${weather.status} fixtures must carry wind_speed_mps.`);
    assert(typeof weather.wind_direction_deg === 'number', `${label} ${weather.status} fixtures must carry wind_direction_deg.`);
    assert(typeof weather.temperature_c === 'number', `${label} ${weather.status} fixtures must carry temperature_c.`);
  }

  if (weather.status === 'unavailable') {
    assert(weather.authoritative === false, `${label} unavailable fixtures must not be authoritative.`);
    assert(weather.wind_speed_mps === null, `${label} unavailable fixtures must not expose wind_speed_mps.`);
    assert(weather.wind_direction_deg === null, `${label} unavailable fixtures must not expose wind_direction_deg.`);
    assert(weather.temperature_c === null, `${label} unavailable fixtures must not expose temperature_c.`);
  }
};

const assertUrbanInputQuality = (quality, buildingStatus, roadStatus, weatherStatus, label) => {
  validateWithSchema(validateUrban, quality, label);
  assertIsoTimestamp(quality.evaluated_at, `${label}.evaluated_at`);
  assert(
    quality.prerequisite_statuses.building_selection === buildingStatus
      && quality.prerequisite_statuses.road_width === roadStatus
      && quality.prerequisite_statuses.weather === weatherStatus,
    `${label} prerequisite statuses must mirror the nested evidence statuses.`
  );

  const allOfficial = [buildingStatus, roadStatus, weatherStatus].every((status) => status === 'official_verified');

  if (allOfficial) {
    assert(quality.status === 'pass', `${label} must pass only when every prerequisite is official_verified.`);
    assert(quality.hold_reasons.length === 0, `${label} pass fixtures must not carry hold_reasons.`);
  } else {
    assert(quality.status === 'hold', `${label} must hold when any prerequisite is not official_verified.`);
    assert(quality.hold_reasons.length > 0, `${label} hold fixtures must carry hold_reasons.`);
  }
};

const assertEvaluationEvidence = (evaluation, label) => {
  validateWithSchema(validateEvaluation, evaluation, label);
  assertIsoTimestamp(evaluation.evaluated_at, `${label}.evaluated_at`);

  const nestedSelectionIds = [
    evaluation.selection_id,
    evaluation.building_selection.selection_id,
    evaluation.road_width.selection_id,
    evaluation.weather.selection_id,
    evaluation.input_quality.selection_id
  ];
  const nestedCorrelationIds = [
    evaluation.correlation_id,
    evaluation.building_selection.correlation_id,
    evaluation.road_width.correlation_id,
    evaluation.weather.correlation_id,
    evaluation.input_quality.correlation_id
  ];

  assert(new Set(nestedSelectionIds).size === 1, `${label} must carry one shared selection_id across nested evidence.`);
  assert(new Set(nestedCorrelationIds).size === 1, `${label} must carry one shared correlation_id across nested evidence.`);

  assertBuildingEvidence(evaluation.building_selection, `${label}.building_selection`);
  assertRoadEvidence(evaluation.road_width, `${label}.road_width`);
  assertWeatherEvidence(evaluation.weather, `${label}.weather`);
  assertUrbanInputQuality(
    evaluation.input_quality,
    evaluation.building_selection.status,
    evaluation.road_width.status,
    evaluation.weather.status,
    `${label}.input_quality`
  );

  if (evaluation.input_quality.status === 'pass') {
    assert(evaluation.verdict !== 'HOLD', `${label} pass fixtures must not emit verdict=HOLD.`);
    assert(evaluation.prerequisites_met === true, `${label} pass fixtures must mark prerequisites_met=true.`);
    assert(typeof evaluation.fcanyon.value === 'number', `${label} pass fixtures must carry fcanyon.value.`);
    assert(evaluation.hold_reasons.length === 0, `${label} pass fixtures must not carry hold_reasons.`);
  } else {
    assert(evaluation.verdict === 'HOLD', `${label} hold fixtures must emit verdict=HOLD.`);
    assert(evaluation.prerequisites_met === false, `${label} hold fixtures must mark prerequisites_met=false.`);
    assert(evaluation.fcanyon.value === null, `${label} hold fixtures must not carry fcanyon.value.`);
    assert(evaluation.hold_reasons.length > 0, `${label} hold fixtures must carry hold_reasons.`);
  }
};

const cityHallCandidate = localOfficialCache.find((entry) => {
  const properties = entry?.properties ?? {};
  return [properties.display_name, properties.building_name, properties.name].includes('서울특별시청');
});

const gimpoApartmentCandidate = localOfficialCache.find((entry) => {
  const properties = entry?.properties ?? {};
  return properties.buld_nm === '김포한강엘에이치솔터마을2단지' && properties.buld_nm_dc === '213동';
});

const hasRetainedRawReceipt = (candidate) => {
  if (!candidate || typeof candidate !== 'object') {
    return false;
  }

  return ['raw_receipt', 'upstream_receipt', 'fixture_receipt', 'receipt'].some((key) => key in candidate || key in (candidate.properties ?? {}));
};

const caseResults = [];
const buildingCoverage = new Set();
const roadCoverage = new Set();
const weatherCoverage = new Set();

assert(fixturesDocument.fixture_origin === 'synthetic_contract_matrix', 'The fixture document must declare fixture_origin=synthetic_contract_matrix.');
assert(Array.isArray(fixturesDocument.cases) && fixturesDocument.cases.length > 0, 'The fixture document must include at least one case.');

for (const fixtureCase of fixturesDocument.cases) {
  const label = `fixture:${fixtureCase.name}`;
  const evaluation = fixtureCase.evaluation;

  assertEvaluationEvidence(evaluation, label);

  buildingCoverage.add(evaluation.building_selection.status);
  roadCoverage.add(evaluation.road_width.status);
  weatherCoverage.add(evaluation.weather.status);

  caseResults.push({
    name: fixtureCase.name,
    binding: fixtureCase.binding,
    statuses: {
      building_selection: evaluation.building_selection.status,
      road_width: evaluation.road_width.status,
      weather: evaluation.weather.status,
      input_quality: evaluation.input_quality.status
    },
    verdict: evaluation.verdict,
    prerequisites_met: evaluation.prerequisites_met
  });
}

for (const [label, coverage] of [
  ['building_selection', buildingCoverage],
  ['road_width', roadCoverage],
  ['weather', weatherCoverage]
]) {
  assert(
    allowedEvidenceStatuses.every((status) => coverage.has(status)),
    `${label} fixtures must cover ${allowedEvidenceStatuses.join(', ')}.`
  );
}

const schemaSnapshotPaths = [
  requiredPaths.commonSchema,
  requiredPaths.buildingSchema,
  requiredPaths.roadSchema,
  requiredPaths.weatherSchema,
  requiredPaths.urbanSchema,
  requiredPaths.evaluationSchema
];

const schemaSnapshot = {
  fixture_version: fixturesDocument.fixture_version,
  allowed_evidence_statuses: allowedEvidenceStatuses,
  schema_files: [
    commonSchema,
    buildingSchema,
    roadSchema,
    weatherSchema,
    urbanSchema,
    evaluationSchema
  ].map((schema, index) => ({
    order: index + 1,
    id: schema.$id,
    path: relativeToRepo(schemaSnapshotPaths[index]),
    sha256: sha256(JSON.stringify(schema))
  })),
  status_coverage: {
    building_selection: [...buildingCoverage],
    road_width: [...roadCoverage],
    weather: [...weatherCoverage]
  }
};

const validationReport = {
  fixture_version: fixturesDocument.fixture_version,
  fixture_origin: fixturesDocument.fixture_origin,
  overall_pass: true,
  case_results: caseResults,
  fixture_discovery: {
    local_official_cache: {
      status: localOfficialCacheSource,
      source_path: relativeToRepo(localOfficialCachePath)
    },
    seoul_city_hall_cache_candidate: cityHallCandidate
      ? {
          status: 'CACHE_CANDIDATE_FOUND',
          display_name: cityHallCandidate.properties?.display_name ?? cityHallCandidate.properties?.building_name ?? cityHallCandidate.properties?.name ?? null,
          pk: cityHallCandidate.properties?.pk ?? null
        }
      : {
          status: 'CACHE_CANDIDATE_MISSING'
        },
    gimpo_receipt_backed_apartment: gimpoApartmentCandidate && hasRetainedRawReceipt(gimpoApartmentCandidate)
      ? {
          status: 'OFFICIAL_FIXTURE_READY',
          building_name: gimpoApartmentCandidate.properties?.buld_nm ?? null,
          building_detail_name: gimpoApartmentCandidate.properties?.buld_nm_dc ?? null
        }
      : {
          status: 'OFFICIAL_FIXTURE_UNAVAILABLE',
          reason: 'missing_retained_raw_receipt',
          building_name: gimpoApartmentCandidate?.properties?.buld_nm ?? null,
          building_detail_name: gimpoApartmentCandidate?.properties?.buld_nm_dc ?? null
        }
  }
};

await mkdir(artifactsDir, { recursive: true });
await writeFile(path.join(artifactsDir, 'evidence-schema-snapshot.json'), `${JSON.stringify(schemaSnapshot, null, 2)}\n`);
await writeFile(path.join(artifactsDir, 'fixture-validation-report.json'), `${JSON.stringify(validationReport, null, 2)}\n`);

console.log('Evidence harness artifacts are present.');
console.log(`Validated ${caseResults.length} evidence fixture cases offline.`);
console.log(`Fixture discovery: City Hall=${validationReport.fixture_discovery.seoul_city_hall_cache_candidate.status}, Gimpo=${validationReport.fixture_discovery.gimpo_receipt_backed_apartment.status}`);
