(function () {
    const toFiniteNumber = (value) => {
        const num = typeof value === 'number' ? value : parseFloat(value);
        return Number.isFinite(num) ? num : null;
    };

    const roundToOne = (value) => {
        const num = toFiniteNumber(value);
        return num === null ? null : Math.round(num * 10) / 10;
    };

    const formatNumber = (value, digits = 1, fallback = '-') => {
        const num = toFiniteNumber(value);
        return num === null ? fallback : num.toFixed(digits);
    };

    const normalizeBearingDifference = (a, b) => {
        const diff = Math.abs((Number(a || 0) - Number(b || 0)) % 360);
        return diff > 180 ? 360 - diff : diff;
    };

    const inferWindAlignment = (routeBearing, windDirection) => {
        const diff = normalizeBearingDifference(routeBearing, windDirection);
        if (diff <= 30 || diff >= 150) return '일치';
        if (diff >= 60 && diff <= 120) return '직각';
        return '불명';
    };

    const normalizeDecisionForDisplay = (status) => status === 'NO_GO' ? 'NO-GO' : status;

    const judgmentSeverity = (status) => ({
        'GO': 0,
        'HOLD': 1,
        'RESTRICT': 2,
        'NO-GO': 3
    }[normalizeDecisionForDisplay(status)] ?? 1);

    const buildOperationalStageState = ({
        selectionId = null,
        buildingEvidence = null,
        canyonEvidence = null,
        weatherEvidence = null,
        evaluation = null,
        loading = false
    } = {}) => {
        const normalizedSelectionId = typeof selectionId === 'string' && selectionId.trim()
            ? selectionId.trim()
            : null;
        const building = buildingEvidence && typeof buildingEvidence === 'object' ? buildingEvidence : {};
        const canyon = canyonEvidence && typeof canyonEvidence === 'object' ? canyonEvidence : {};
        const weather = weatherEvidence && typeof weatherEvidence === 'object' ? weatherEvidence : {};
        const buildingReceipt = building.receipt && typeof building.receipt === 'object' ? building.receipt : {};
        const canyonReceipt = canyon.receipt && typeof canyon.receipt === 'object' ? canyon.receipt : {};
        const quality = evaluation?.input_quality;
        const correlation = evaluation?.correlation_id;
        const matchesSelection = receipt => !!normalizedSelectionId && receipt?.selection_id === normalizedSelectionId;
        const bound = evidence => matchesSelection(evidence)
            && matchesSelection(evidence.receipt)
            && evidence.correlation_id === correlation && evidence.receipt.correlation_id === correlation
            && evidence.status === 'official_verified' && evidence.official_available === true;
        const buildingSelectionMatches = matchesSelection(buildingReceipt);
        const canyonSelectionMatches = matchesSelection(canyonReceipt);
        const buildingHeight = toFiniteNumber(building.height_m ?? building.estimated_height_m ?? evaluation?.urban_factors?.H);
        const facadeGap = toFiniteNumber(canyon.facade_gap_m ?? evaluation?.urban_factors?.W);
        const fcanyon = toFiniteNumber(evaluation?.urban_factors?.Fcanyon);
        const sourceChain = (value) => normalizeSourceChain(value?.source_chain).length > 0 || !!value?.source;
        const buildingVerified = building.official_available === true
            && buildingReceipt.kind === 'official_building_height'
            && buildingSelectionMatches
            && buildingHeight !== null
            && buildingHeight > 0
            && sourceChain(building);
        const canyonVerified = canyon.official_available === true
            && canyonReceipt.kind === 'official_canyon_width'
            && canyonReceipt.target_geometry_receipt === true
            && canyonReceipt.opposing_geometry_receipt === true
            && canyonReceipt.road_geometry_receipt === true
            && canyonReceipt.road_crossing_verified === true
            && canyonSelectionMatches
            && facadeGap !== null
            && facadeGap > 0
            && sourceChain(canyon);
        const weatherVerified = weather.available === true
            && weather.authoritative === true
            && weather.stale_cache === false
            && sourceChain(weather)
            && (!evaluation || (weather.receipt?.kind === 'kma_weather_observation' && matchesSelection(weather.receipt)));
        const normalDecision = ['GO', 'RESTRICT', 'NO_GO', 'NO-GO'].includes(String(evaluation?.final_judgment || ''));
        const decisionVerified = normalDecision
            && buildingVerified
            && canyonVerified
            && weatherVerified
            && matchesSelection(evaluation)
            && evaluation.source === 'backend' && evaluation.stale_cache === false
            && evaluation.official_available === true
            && quality?.status === 'ready'
            && Array.isArray(quality.missing_prerequisites) && quality.missing_prerequisites.length === 0
            && typeof correlation === 'string' && correlation.trim().length > 0
            && [building, canyon, weather].every(bound)
            && evaluation.building_evidence === building && evaluation.canyon_evidence === canyon
            && evaluation.weather_evidence === weather
            && evaluation.urban_factors?.H === building.height_m
            && evaluation.urban_factors?.W === canyon.facade_gap_m
            && Number.isFinite(evaluation.ews) && evaluation.ews >= 0
            && Number.isFinite(evaluation.urban_factors?.Fcanyon) && fcanyon > 0;
        const fcanyonVerified = decisionVerified && fcanyon !== null;

        const stage = (verified, hasEvidence, value, reason) => ({
            status: verified ? 'verified' : (loading && !hasEvidence ? 'loading' : (hasEvidence ? 'hold' : 'idle')),
            verified,
            value,
            reason: verified ? null : reason
        });
        const stages = {
            building: stage(
                buildingVerified,
                Object.keys(building).length > 0,
                buildingHeight,
                building.reason || (!normalizedSelectionId ? 'missing_selection_id' : 'official_building_receipt_unverified')
            ),
            canyon: stage(
                canyonVerified,
                Object.keys(canyon).length > 0,
                facadeGap,
                canyon.reason || (!normalizedSelectionId ? 'missing_selection_id' : 'official_canyon_receipt_unverified')
            ),
            weather: stage(
                weatherVerified,
                Object.keys(weather).length > 0,
                weather.source || null,
                weather.reason || 'authoritative_weather_receipt_unverified'
            ),
            fcanyon: stage(
                fcanyonVerified,
                !!evaluation,
                fcanyon,
                'fcanyon_requires_verified_building_canyon_weather_snapshot'
            ),
            decision: stage(
                decisionVerified,
                !!evaluation,
                decisionVerified ? normalizeDecisionForDisplay(evaluation.final_judgment) : 'HOLD',
                evaluation?.message || 'decision_requires_backend_correlation_receipt'
            )
        };
        const prerequisites = Object.entries(stages)
            .filter(([, value]) => !value.verified)
            .map(([key, value]) => ({ stage: key, reason: value.reason || `${key}_unverified` }));

        return {
            selection_id: normalizedSelectionId,
            correlation_id: decisionVerified ? evaluation.correlation_id : null,
            status: decisionVerified ? 'verified' : (loading ? 'loading' : 'hold'),
            label: decisionVerified ? `판정 ${normalizeDecisionForDisplay(evaluation.final_judgment)}` : (loading ? '공식 근거 확인 중' : '공식 근거 미완료 · HOLD'),
            can_operate: decisionVerified && evaluation.final_judgment === 'GO',
            stages,
            prerequisites
        };
    };

    const calculateRouteBearing = (startPoint, endPoint) => {
        const lat1 = startPoint.lat * Math.PI / 180;
        const lat2 = endPoint.lat * Math.PI / 180;
        const dLon = (endPoint.lon - startPoint.lon) * Math.PI / 180;
        const y = Math.sin(dLon) * Math.cos(lat2);
        const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
        return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    };

    const getEstimateDescriptor = (estimate = {}) => {
        const method = String(estimate.method || estimate.source || estimate.calc_basis || '').toLowerCase();
        const confidence = toFiniteNumber(estimate.confidence);
        const isMeasured = /osm 실측|실측|measured|survey|building_register|building_ledger/.test(method)
            && !/floor(?:_|-|\s)?(?:count|estimate)|derived|heuristic/.test(method);
        const isCoordinateGuess = method.includes('coordinate_based') || method.includes('용도지역') || method.includes('zoning');
        const isReliable = isMeasured || (!isCoordinateGuess && confidence !== null && confidence >= 0.7);

        return {
            method,
            confidence,
            isMeasured,
            isCoordinateGuess,
            isReliable
        };
    };

    const normalizeSourceChain = (sourceChain) => {
        if (Array.isArray(sourceChain)) {
            return sourceChain.map(item => String(item).trim()).filter(Boolean);
        }

        if (typeof sourceChain === 'string' && sourceChain.trim()) {
            return sourceChain
                .split(' · ')
                .flatMap(item => String(item).split(' + '))
                .map(item => item.trim())
                .filter(Boolean);
        }

        return [];
    };

    const combineSourceChains = (...chains) => {
        const merged = [];
        const seen = new Set();

        chains.flatMap(normalizeSourceChain).forEach(item => {
            if (seen.has(item)) return;
            seen.add(item);
            merged.push(item);
        });

        return merged;
    };

    const formatSourceChain = (sourceChain) => {
        const normalized = normalizeSourceChain(sourceChain);
        return normalized.length ? normalized.join(' · ') : '-';
    };

    const resolveBuildingConfidence = (...values) => {
        const numbers = values
            .map(value => Number(value))
            .filter(value => Number.isFinite(value));

        if (!numbers.length) return null;

        return Number((numbers.reduce((sum, value) => sum + value, 0) / numbers.length).toFixed(2));
    };

    const getOfficialBuildingId = (...values) => {
        for (const value of values) {
            if (!value || typeof value !== 'object') continue;
            const properties = value.properties && typeof value.properties === 'object' ? value.properties : {};
            const candidate = value.official_building_id
                || value.building_id
                || value.bd_mgt_sn
                || value.mgm_bldrgst_pk
                || properties.official_building_id
                || properties.building_id
                || properties.bd_mgt_sn
                || properties.mgm_bldrgst_pk;
            if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
        }
        return null;
    };

    const isClosedOfficialBuildingRing = (ring) => {
        if (!Array.isArray(ring) || ring.length < 4) return false;
        const coordinatesAreFinite = ring.every((coordinate) => (
            Array.isArray(coordinate)
            && coordinate.length >= 2
            && Number.isFinite(Number(coordinate[0]))
            && Number.isFinite(Number(coordinate[1]))
        ));
        if (!coordinatesAreFinite) return false;
        const first = ring[0];
        const last = ring[ring.length - 1];
        return Number(first[0]) === Number(last[0]) && Number(first[1]) === Number(last[1]);
    };

    const getOfficialBuilding3DReceiptState = (building) => {
        const footprint = building?.footprint && typeof building.footprint === 'object' ? building.footprint : {};
        const geometryReceipt = building?.geometry_receipt && typeof building.geometry_receipt === 'object'
            ? building.geometry_receipt
            : footprint?.geometry_receipt && typeof footprint.geometry_receipt === 'object'
                ? footprint.geometry_receipt
                : building?.official_geometry_receipt && typeof building.official_geometry_receipt === 'object'
                    ? building.official_geometry_receipt
                    : null;
        const heightReceipt = building?.verified_height_receipt && typeof building.verified_height_receipt === 'object'
            ? building.verified_height_receipt
            : null;
        const geometry = Array.isArray(building?.geometry) ? building.geometry : null;
        const selectionId = typeof building?.selection_id === 'string' && building.selection_id.trim()
            ? building.selection_id.trim()
            : null;
        const officialBuildingId = getOfficialBuildingId(building, footprint, geometryReceipt, heightReceipt);
        const geometrySelectionMatches = !!selectionId
            && footprint?.selection_id === selectionId
            && geometryReceipt?.selection_id === selectionId;
        const heightSelectionMatches = !!selectionId && heightReceipt?.selection_id === selectionId;
        const geometryBuildingMatches = !!officialBuildingId
            && getOfficialBuildingId(footprint) === officialBuildingId
            && getOfficialBuildingId(geometryReceipt) === officialBuildingId;
        const heightBuildingMatches = !!officialBuildingId && getOfficialBuildingId(heightReceipt) === officialBuildingId;
        const geometryConfirmed = building?.official_footprint_available === true
            && building?.feature_info?.selection_kind !== 'road'
            && building?.official_selection_match === true
            && building?.render_policy === 'official_footprint'
            && (building?.official_geometry_receipt === true || !!geometryReceipt)
            && geometryReceipt?.kind === 'official_building_geometry'
            && typeof geometryReceipt?.geometry_hash === 'string'
            && geometryReceipt.geometry_hash.trim().length >= 16
            && isClosedOfficialBuildingRing(geometry)
            && geometrySelectionMatches
            && geometryBuildingMatches;
        const heightM = Number(building?.verified_height_m);
        const receiptHeightM = Number(heightReceipt?.height_m);
        const heightSource = combineSourceChains(
            heightReceipt?.source,
            heightReceipt?.source_chain,
            building?.verified_height_source,
            building?.height_source,
            building?.building_height_source
        ).join(' ').toLowerCase();
        const lowTrustHeight = /coordinate_based|osm|overpass|estimate|estimated|heuristic|floor_count|derived/.test(heightSource);
        const heightConfirmed = building?.verified_height_available === true
            && building?.isMeasured === true
            && building?.height_estimated_from_official_floors !== true
            && heightReceipt?.kind === 'official_building_height'
            && heightSelectionMatches
            && heightBuildingMatches
            && Number.isFinite(heightM)
            && heightM > 0
            && Number.isFinite(receiptHeightM)
            && Math.abs(heightM - receiptHeightM) < 0.001
            && !lowTrustHeight;
        const fallbackEligible = geometryConfirmed && heightConfirmed
            && geometryReceipt.geometry_hash === heightReceipt.geometry_hash
            && /^[0-9a-f]{64}$/.test(geometryReceipt.geometry_hash)
            && geometryReceipt.source_origin === 'vworld_wfs'
            && heightReceipt.source === 'molit_building_hub'
            && !!heightReceipt.record_id
            && heightReceipt.record_id === building?.building_selection?.official_registry_receipt?.record_id
            && heightReceipt.height_m === building?.building_selection?.fields?.height_m
            && JSON.stringify(geometry) === JSON.stringify(building?.building_selection?.official_footprint_receipt?.geometry);
        const reason = fallbackEligible
            ? 'official_geometry_and_height_receipts_verified'
            : !selectionId
                ? 'missing_selection_id'
                : !isClosedOfficialBuildingRing(geometry)
                    ? 'official_geometry_ring_unconfirmed'
                    : !officialBuildingId
                        ? 'official_building_id_unconfirmed'
                : !geometrySelectionMatches || !heightSelectionMatches
                            ? 'receipt_selection_id_mismatch'
                            : !geometryBuildingMatches || !heightBuildingMatches
                                ? 'receipt_official_building_id_mismatch'
                                : !geometryConfirmed
                                    ? 'official_geometry_receipt_unconfirmed'
                                    : 'official_height_receipt_unconfirmed';

        return {
            state: fallbackEligible ? 'official_building_shape_confirmed' : 'official_building_shape_unconfirmed',
            reason,
            geometry_confirmed: geometryConfirmed,
            height_confirmed: heightConfirmed,
            fallback_eligible: fallbackEligible,
            selection_id: selectionId,
            official_building_id: officialBuildingId,
            geometry: fallbackEligible ? geometry : null,
            height_m: fallbackEligible ? heightM : null,
            label_policy: fallbackEligible ? 'fallback-labels-minimized' : 'no-fallback-object'
        };
    };

    const OFFICIAL_FOOTPRINT_SELECTION_TOLERANCE_M = 18;

    const buildOfficialDisplayName = (primaryName, detailName) => {
        const primary = String(primaryName || '').trim();
        const detail = String(detailName || '').trim();
        if (primary && detail && primary !== detail && !primary.includes(detail)) {
            return `${primary} ${detail}`.trim();
        }
        return primary || detail || null;
    };

    const normalizeClickFeatureInfo = (raw = {}) => {
        if (!raw || typeof raw !== 'object') return null;

        const candidates = [
            raw,
            raw.featureInfo,
            raw.feature,
            raw.properties,
            raw.data,
            raw.result,
            raw.payload,
            raw.value
        ].filter(item => item && typeof item === 'object');

        const pick = (...keys) => {
            for (const candidate of candidates) {
                for (const key of keys) {
                    const value = candidate?.[key];
                    if (value !== undefined && value !== null && value !== '') return value;
                }
            }
            return null;
        };

        const objectify = (value) => {
            if (value && typeof value === 'object' && !Array.isArray(value)) return { ...value };
            return null;
        };

        const building = objectify(pick('building', 'buildingInfo', 'building_info'));
        const road = objectify(pick('road', 'roadInfo', 'road_info'));
        const landuse = pick('landuse', 'land_use', 'zoning_type', 'zoning');
        const buildingName = building?.name
            || building?.title
            || building?.building_name
            || building?.display_name
            || building?.label
            || null;
        const roadName = road?.name
            || road?.title
            || road?.road_name
            || road?.display_name
            || road?.label
            || null;
        const selectionKind = String(
            pick('selection_kind', 'selectionKind')
            || (building ? 'building' : (road ? 'road' : (landuse ? 'landuse' : null)))
            || ''
        ).trim() || null;
        const geometry = Array.isArray(pick('geometry'))
            ? pick('geometry')
            : (Array.isArray(building?.geometry) ? building.geometry : null);
        const source = String(
            pick('source', 'source_type', 'sourceType', 'provider', 'layer')
            || (raw.featureInfo ? 'vworld_feature_info' : 'feature_info')
        );
        const confidenceRaw = pick('confidence', 'score', 'probability', 'reliability');
        const confidence = Number.isFinite(Number(confidenceRaw)) ? Number(confidenceRaw) : null;
        const name = buildingName
            || pick('name', 'title', 'building_name', 'display_name', 'label')
            || roadName
            || (building ? '선택된 건물' : null);
        const address = building?.address
            || building?.fullAddress
            || building?.formatted_address
            || pick('address', 'addr', 'fullAddress', 'roadAddress', 'formatted_address')
            || road?.address
            || null;
        const sourceChain = normalizeSourceChain(
            pick('source_chain', 'sourceChain')
            || (pick('provenance') && pick('provenance')?.source_chain)
            || source
        );

        if (!building && !road && !landuse && !name && !address && !geometry) return null;

        return {
            source,
            source_chain: sourceChain.length ? sourceChain : [source],
            confidence,
            name,
            address,
            building,
            road,
            landuse,
            geometry,
            building_name: buildingName,
            road_name: roadName,
            selection_kind: selectionKind,
            raw
        };
    };

    const normalizeOfficialFootprintProperties = (properties = {}, footprintMeta = {}) => {
        if (!properties || typeof properties !== 'object') return null;

        const pickString = (...keys) => {
            for (const key of keys) {
                const value = properties?.[key];
                if (typeof value === 'string' && value.trim()) return value.trim();
                if (typeof value === 'number' && Number.isFinite(value)) return String(value);
            }
            return null;
        };

        const pickNumber = (...keys) => {
            for (const key of keys) {
                const value = toFiniteNumber(properties?.[key]);
                if (value !== null) return value;
            }
            return null;
        };

        const sourceHints = normalizeSourceChain(
            footprintMeta?.source_origin
            || footprintMeta?.source_chain
            || footprintMeta?.source
            || footprintMeta?.profile_source
            || properties?.source
            || properties?.official_footprint_source
            || properties?.profile_source
            || properties?.building_source
        );
        const sourceText = sourceHints.join(' ').toLowerCase();
        const isCacheBackedSource = /footprint_cache|official_footprint_cache/.test(sourceText);
        const isOfficialSource = footprintMeta?.official_footprint_available === true;

        const groundFloors = pickNumber('gro_flo_co', 'building:levels', 'levels', 'floors', 'floor_count');
        const undergroundFloors = pickNumber('und_flo_co', 'underground_floors', 'underground_levels');
        const explicitHeight = isCacheBackedSource
            ? pickNumber('height_m', 'buld_hg', 'building_height_m', 'total_height')
            : pickNumber('height_m', 'buld_hg', 'building_height_m', 'height', 'total_height');
        const primaryName = pickString('display_name', 'buld_nm', 'building_name', 'name', 'name:ko', 'label');
        const detailName = pickString('buld_nm_dc');
        const name = buildOfficialDisplayName(primaryName, detailName);
        const roadName = pickString('rd_nm', 'road_name', 'street_name');
        const addressParts = [
            pickString('sido'),
            pickString('sigungu'),
            pickString('gu'),
            roadName
        ].filter(Boolean);
        const derivedHeight = Number.isFinite(explicitHeight)
            ? roundToOne(explicitHeight)
            : Number.isFinite(groundFloors)
                ? roundToOne(groundFloors * 3.3)
                : null;
        const hasMeaningfulValues = !!(name || roadName || addressParts.length || Number.isFinite(groundFloors) || Number.isFinite(undergroundFloors) || Number.isFinite(explicitHeight));

        if (!isOfficialSource || (!hasMeaningfulValues && !isCacheBackedSource)) return null;

        return {
            raw: { ...properties },
            display_name: name,
            name,
            road_name: roadName,
            address: addressParts.length ? addressParts.join(' ').trim() : null,
            ground_floors: Number.isFinite(groundFloors) ? groundFloors : null,
            underground_floors: Number.isFinite(undergroundFloors) ? undergroundFloors : null,
            explicit_height_m: Number.isFinite(explicitHeight) ? explicitHeight : null,
            estimated_height_m: derivedHeight,
            height_estimated_from_official_floors: !Number.isFinite(explicitHeight) && Number.isFinite(groundFloors),
            source: /vworld_wfs/.test(sourceText) ? 'vworld_wfs' : (footprintMeta?.official_footprint_source || footprintMeta?.source || 'official_footprint'),
            source_chain: sourceHints.length ? sourceHints : ['vworld_wfs'],
            source_origin: /vworld_wfs/.test(sourceText) ? 'vworld_wfs' : (footprintMeta?.source_origin || footprintMeta?.source || 'footprint_cache'),
            profile_source: footprintMeta?.profile_source || 'wfs',
            confidence: 0.96,
            building_confidence: 0.96,
            has_official_values: !!(name || roadName || addressParts.length || Number.isFinite(groundFloors) || Number.isFinite(explicitHeight))
        };
    };

    // A VWorld polygon can describe the parcel even if the registry is offline.
    // Its legacy height and floor attributes must never populate the assessment.
    const evaluatedMeasurements = (data, id, mapBuilding) => {
        const site = data?.building_selection;
        const initial = mapBuilding?.building_selection;
        const building = data?.building_evidence;
        const height = building?.height_m;
        const receipt = building?.receipt;
        const registry = receipt?.registry_receipt;
        const record = site?.official_registry_receipt;
        const outline = site?.official_footprint_receipt;
        const field = site?.field_sources?.height_m;
        const current = !!id && data?.selection_id === id && data.stale_cache === false;
        const verified = current && site?.selection_id === id && site.status === 'official_verified'
            && building?.selection_id === id && building.official_available === true
            && building.height_receipt_complete === true && building.height_is_floor_derived === false
            && receipt?.kind === 'official_building_height' && receipt.selection_id === id
            && receipt.geometry_receipt === true && receipt.selection_match === true
            && record?.kind === 'molit_building_hub_title' && record.selection_id === id
            && registry?.selection_id === id && registry.kind === record.kind
            && !!record.record_id && registry.record_id === record.record_id
            && /^\d{25}$/.test(site.bd_mgt_sn) && record.bd_mgt_sn === site.bd_mgt_sn && registry.bd_mgt_sn === site.bd_mgt_sn
            && outline?.selection_id === id && outline.kind === 'verified_building_footprint'
            && outline.point_inside === true && outline.source_origin === 'vworld_wfs' && isClosedOfficialBuildingRing(outline.geometry)
            && Number.isFinite(height) && height > 0 && field?.source === 'molit_building_hub'
            && field.status === 'official_verified' && field.property_key === 'heit'
            && field.value === height && site.fields?.height_m === height;
        const sameBuilding = !!(verified && initial?.selection_id === id && initial.bd_mgt_sn === site.bd_mgt_sn
            && initial.official_registry_receipt?.record_id === record.record_id && initial.fields?.height_m === height
            && JSON.stringify(initial.official_footprint_receipt?.geometry) === JSON.stringify(outline.geometry));
        const canyon = data?.canyon_evidence;
        const width = canyon?.receipt;
        const gapVerified = current && canyon?.selection_id === id && canyon.official_available === true
            && Number.isFinite(canyon.facade_gap_m) && canyon.facade_gap_m > 0
            && width?.selection_id === id && width.kind === 'official_canyon_width'
            && width.target_geometry_receipt === true && width.opposing_geometry_receipt === true
            && width.road_geometry_receipt === true && width.road_crossing_verified === true;
        return { height: verified && (!initial || sameBuilding) ? height : null,
            gap: gapVerified ? canyon.facade_gap_m : null, sameBuilding };
    };

    const selectedBuilding = (height, footprint, click, id) => {
        const matches = value => !!id && value?.selection_id === id && value.stale_cache === false
            && value.available === true && value.official_available === true
            && value.official_geometry_receipt === true && value.official_selection_match === true
            && value.official_footprint_available === true;
        const site = height?.building_selection;
        const other = footprint?.building_selection;
        const management = footprint?.properties?.bd_mgt_sn;
        const polygon = footprint?.geometry;
        const hasShape = click?.selection_kind !== 'road' && matches(footprint) && footprint.source_origin === 'vworld_wfs'
            && isClosedOfficialBuildingRing(polygon) && /^\d{25}$/.test(management)
            && other?.selection_id === id && other.bd_mgt_sn === management;
        const sameSite = selection => {
            const geometry = selection?.official_footprint_receipt;
            const registry = selection?.official_registry_receipt;
            return selection?.selection_id === id && selection.status === 'official_verified'
                && selection.bd_mgt_sn === management && registry?.bd_mgt_sn === management
                && registry.kind === 'molit_building_hub_title' && !!registry.record_id
                && geometry?.kind === 'verified_building_footprint' && geometry.point_inside === true
                && geometry.source_origin === 'vworld_wfs' && JSON.stringify(geometry.geometry) === JSON.stringify(polygon);
        };
        const fieldMatches = (key, name, column, value) => [site?.field_sources?.[key], other?.field_sources?.[key], height?.field_sources?.[name]]
            .every(field => field?.source === 'molit_building_hub' && field.status === 'official_verified'
                && field.property_key === column && field.value === value)
            && site.fields[key] === value && other.fields[key] === value;
        const ok = hasShape && matches(height) && sameSite(site) && sameSite(other)
            && site.official_registry_receipt.record_id === other.official_registry_receipt.record_id
            && footprint.registry_status === 'official_verified' && !footprint.registry_reason
            && height.source === 'official_building_height' && height.status === 'official_verified'
            && height.receipt?.kind === 'official_building_height' && height.receipt.geometry_receipt === true
            && height.receipt.selection_match === true && !height.height_estimated_from_official_floors
            && Number.isFinite(height.estimated_height_m) && height.estimated_height_m > 0
            && fieldMatches('height_m', 'estimated_height_m', 'heit', height.estimated_height_m);
        const floors = ok && Number.isInteger(height.estimated_floors) && height.estimated_floors > 0
            && fieldMatches('floor_count', 'estimated_floors', 'grndFlrCnt', height.estimated_floors)
            ? height.estimated_floors : null;
        const label = ok ? height.display_name : hasShape ? footprint.display_name : null;
        return {
            selection_id: id, building_selection: ok ? site : null, display_name: label,
            address: hasShape ? other.address : null, feature_info: click, footprint: hasShape ? footprint : null,
            official_building_id: hasShape ? management : null, official_footprint_available: hasShape,
            official_geometry_receipt: hasShape, official_selection_match: hasShape, official_building_data: ok,
            render_policy: hasShape ? 'official_footprint' : 'no_official_footprint',
            source: ok ? height.source : hasShape ? footprint.source : 'unavailable',
            source_chain: ok ? height.source_chain : hasShape ? [footprint.source] : [],
            building_confidence: ok ? height.building_confidence : null,
            field_sources: ok ? site.field_sources : {}, isMeasured: ok, verified_height_available: ok,
            verified_height_receipt: ok ? height.receipt : null, verified_height_source: ok ? height.source : null,
            verified_height_m: ok ? site.fields.height_m : null, estimated_height_m: ok ? height.estimated_height_m : null,
            estimated_floors: floors, building_height_source: ok ? height.source : 'height_unverified',
            provenance_label: ok ? '건축물대장 확인' : hasShape ? '건물 윤곽만 확인 · 대장 미확인' : '공식 자료 미확인'
        };
    };

    const buildBuildingProvenance = (heightData, footprintData, clickInfo = null) => {
        const normalizedClick = normalizeClickFeatureInfo(clickInfo);
        if (!heightData && !footprintData && !normalizedClick) return null;
        const clickSource = String(normalizedClick?.source || '').trim();
        const clickIsOfficial = /vworld/i.test(clickSource);
        const selectionKind = String(normalizedClick?.selection_kind || '').trim();
        const clickSourceChain = normalizeSourceChain(normalizedClick?.source_chain || clickSource);
        const heightSourceChain = normalizeSourceChain(heightData?.source_chain || heightData?.source);
        const footprintSourceChain = normalizeSourceChain(footprintData?.source_chain || footprintData?.source);
        const selectionId = typeof footprintData?.selection_id === 'string' && footprintData.selection_id.trim()
            ? footprintData.selection_id.trim()
            : (typeof heightData?.selection_id === 'string' && heightData.selection_id.trim() ? heightData.selection_id.trim() : null);
        const geometryReceipt = footprintData?.geometry_receipt && typeof footprintData.geometry_receipt === 'object'
            ? footprintData.geometry_receipt
            : (footprintData?.official_geometry_receipt && typeof footprintData.official_geometry_receipt === 'object'
                ? footprintData.official_geometry_receipt
                : null);
        const officialBuildingId = getOfficialBuildingId(footprintData, geometryReceipt, heightData, heightData?.verified_height_receipt);
        const footprintSourceIdentity = normalizeSourceChain(
            footprintData?.source_origin
            || footprintData?.official_footprint_source
            || footprintData?.source
            || footprintData?.profile_source
            || footprintData?.properties?.source
            || footprintData?.properties?.official_footprint_source
        );
        const officialFootprint = normalizeOfficialFootprintProperties(footprintData?.properties, footprintData);
        const footprintDisplayName = String(
            footprintData?.display_name
            || footprintData?.properties?.display_name
            || officialFootprint?.display_name
            || ''
        ).trim() || null;
        const sourceChain = combineSourceChains(footprintSourceIdentity, clickSourceChain, footprintSourceChain, heightSourceChain);
        const footprintAvailable = !!(footprintData?.available && Array.isArray(footprintData?.geometry) && footprintData.geometry.length >= 4);
        const footprintSource = footprintAvailable
            ? String(footprintData?.source || 'vworld_wfs')
            : null;
        const buildingSource = clickIsOfficial
            ? (clickSource || 'vworld_feature_info')
            : (footprintSource || String(heightData?.source || clickSource || 'building_profile'));
        const buildingProfileSource = clickIsOfficial
            ? (clickSource || 'vworld_feature_info')
            : String(heightData?.profile_source || footprintData?.profile_source || footprintSource || clickSource || 'coordinate_based');

        const clickBuilding = normalizedClick?.building || {};
        const clickHasOfficialBuildingContext = clickIsOfficial && !!(
            selectionKind === 'building'
            || normalizedClick?.building_name
            || clickBuilding?.name
            || clickBuilding?.label
            || (Array.isArray(normalizedClick?.geometry) && normalizedClick.geometry.length >= 4)
            || (Array.isArray(clickBuilding?.geometry) && clickBuilding.geometry.length >= 4)
        );
        const footprintDistanceM = toFiniteNumber(footprintData?.cache_edge_distance_m ?? footprintData?.cache_distance_m);
        const footprintSourceText = combineSourceChains(footprintSourceIdentity, footprintSourceChain, footprintData?.official_footprint_source, footprintData?.profile_source).join(' ').toLowerCase();
        const cacheBackedFootprint = /footprint_cache|official_footprint_cache/.test(footprintSourceText);
        const footprintSelectionTrusted = !!footprintAvailable && (
            footprintData?.cache_point_inside === true
            || (footprintDistanceM !== null && footprintDistanceM <= OFFICIAL_FOOTPRINT_SELECTION_TOLERANCE_M)
            || cacheBackedFootprint
        );
        const officialFootprintFloors = toFiniteNumber(officialFootprint?.ground_floors)
            ?? toFiniteNumber(officialFootprint?.estimated_floors)
            ?? toFiniteNumber(footprintData?.properties?.estimated_floors)
            ?? toFiniteNumber(footprintData?.properties?.gro_flo_co)
            ?? null;
        const officialFootprintExplicitHeight = toFiniteNumber(officialFootprint?.explicit_height_m);
        const officialFootprintHeight = officialFootprintExplicitHeight
            ?? toFiniteNumber(officialFootprint?.estimated_height_m);
        let heightEstimatedFromOfficialFloors = officialFootprintExplicitHeight === null
            && Number.isFinite(officialFootprintFloors);
        const fallbackHeightFromClick = Number(clickBuilding?.height || 0)
            || (Number.isFinite(Number(clickBuilding?.levels)) ? Number(clickBuilding.levels) * 3.3 : 0);
        const estimatedHeight = Number.isFinite(officialFootprintHeight)
            ? officialFootprintHeight
            : Number.isFinite(Number(heightData?.estimated_height_m))
            ? Number(heightData.estimated_height_m)
            : Number.isFinite(Number(footprintData?.estimated_height_m))
                ? Number(footprintData.estimated_height_m)
                : Number.isFinite(Number(clickBuilding?.height))
                    ? Number(clickBuilding.height)
                    : fallbackHeightFromClick || null;
        const estimatedFloors = Number.isFinite(officialFootprintFloors)
            ? Math.max(1, Math.round(officialFootprintFloors))
            : Number.isFinite(Number(heightData?.estimated_floors))
            ? Math.max(1, Math.round(Number(heightData.estimated_floors)))
            : Number.isFinite(Number(clickBuilding?.levels))
                ? Math.max(1, Math.round(Number(clickBuilding.levels)))
                : Number.isFinite(Number(officialFootprint?.ground_floors))
                    ? Math.max(1, Math.round(Number(officialFootprint.ground_floors)))
                    : (Number.isFinite(estimatedHeight) ? Math.max(1, Math.round(estimatedHeight / 3.3)) : null);
        const hasOfficialFootprintData = footprintAvailable
            && footprintData?.official_footprint_available === true
            && !!officialFootprint
            && footprintSelectionTrusted;
        const hasOfficialGeometryReceipt = hasOfficialFootprintData
            && (footprintData?.official_geometry_receipt === true || !!geometryReceipt);
        const geometry = hasOfficialGeometryReceipt ? footprintData.geometry : null;
        const zoningType = normalizedClick?.landuse
            || clickBuilding?.zoning_type
            || heightData?.zoning_type
            || footprintData?.properties?.zoning_type
            || null;
        const officialFootprintName = officialFootprint?.name
            || footprintDisplayName
            || footprintData?.properties?.buld_nm
            || footprintData?.properties?.buld_nm_dc
            || footprintData?.properties?.name
            || null;
        const officialFootprintAddress = officialFootprint?.address
            || [
                footprintData?.properties?.sido,
                footprintData?.properties?.sigungu,
                footprintData?.properties?.gu,
                officialFootprint?.road_name || footprintData?.properties?.rd_nm
            ].filter(Boolean).join(' ').trim() || null;
        let confidence = resolveBuildingConfidence(
            normalizedClick?.confidence,
            clickBuilding?.confidence,
            heightData?.building_confidence ?? heightData?.confidence,
            footprintData?.building_confidence ?? footprintData?.confidence
        );
        const heightSourceText = combineSourceChains(
            heightSourceChain,
            heightData?.source,
            heightData?.method,
            heightData?.calc_basis,
            heightData?.height_source,
            heightData?.building_height_source
        ).join(' ').toLowerCase();
        const heightDataIsEstimated = /coordinate_based|heuristic|estimate|derived|floor_count|floor_estimate/.test(heightSourceText);
        const heightDataHasOfficialSource = /official|vworld|wfs|building_register|building_ledger|survey|measured/.test(heightSourceText);
        const lowTrustMetricSource = /osm_fallback|overpass_spot_metrics|coordinate_based|heuristic/.test(heightSourceText);
        const hasBuildingContext = !!(
            hasOfficialFootprintData
            || officialFootprint?.name
            || officialFootprint?.address
            || footprintDisplayName
            || clickHasOfficialBuildingContext
            || clickBuilding?.name
            || (Array.isArray(geometry) && geometry.length >= 4)
        );
        if (hasOfficialFootprintData) {
            confidence = Math.max(
                Number.isFinite(Number(confidence)) ? Number(confidence) : 0,
                Number.isFinite(Number(officialFootprint?.building_confidence)) ? Number(officialFootprint.building_confidence) : 0,
                Number.isFinite(Number(officialFootprint?.confidence)) ? Number(officialFootprint.confidence) : 0,
                0.9
            );
        }
        const hasVerifiedHeight = officialFootprintExplicitHeight !== null
            || (!!heightData?.isMeasured && heightDataHasOfficialSource && !heightDataIsEstimated);
        if (hasVerifiedHeight) heightEstimatedFromOfficialFloors = false;
        const isMeasured = hasVerifiedHeight;
        const hasHighConfidenceEstimate = !isMeasured
            && !heightDataIsEstimated
            && !lowTrustMetricSource
            && Number.isFinite(Number(confidence))
            && Number(confidence) >= 0.78;
        const isLowConfidenceEstimate = !isMeasured && (confidence === null ? true : confidence < 0.7);
        const provenanceLabel = isMeasured
            ? (hasOfficialFootprintData ? '공식 footprint + 공식 높이' : '실측/공식')
            : heightEstimatedFromOfficialFloors
                ? '공식 footprint + 공식 층수(높이 환산)'
                : hasOfficialFootprintData
                    ? '공식 footprint + 추정 높이'
                    : (isLowConfidenceEstimate ? '추정(저신뢰)' : '추정(보강)');
        const measuredHeightFromResponse = Number.isFinite(Number(heightData?.estimated_height_m)) && Number(heightData.estimated_height_m) > 0
            ? Number(heightData.estimated_height_m)
            : null;
        const verifiedHeightM = officialFootprintExplicitHeight !== null
            ? officialFootprintExplicitHeight
            : (hasVerifiedHeight ? measuredHeightFromResponse : null);
        const visibleEstimatedHeight = isMeasured
            ? verifiedHeightM
            : ((hasHighConfidenceEstimate || heightEstimatedFromOfficialFloors) ? estimatedHeight : null);
        const visibleEstimatedFloors = (isMeasured || hasHighConfidenceEstimate || heightEstimatedFromOfficialFloors) ? estimatedFloors : null;
        const fieldSources = { ...(heightData?.field_sources || {}) };
        if (hasOfficialFootprintData && Number.isFinite(officialFootprintFloors)) {
            fieldSources.floor_count = {
                source: officialFootprint?.source || footprintSource || 'vworld_wfs',
                status: 'official_verified',
                value: Math.max(1, Math.round(officialFootprintFloors))
            };
        }
        if (Number.isFinite(visibleEstimatedHeight)) {
            fieldSources.height_m = hasVerifiedHeight
                ? {
                    source: officialFootprintExplicitHeight !== null
                        ? (officialFootprint?.source || footprintSource || 'official_height')
                        : (heightData?.height_source || heightData?.source || 'official_height'),
                    status: 'official_verified',
                    value: visibleEstimatedHeight
                }
                : heightEstimatedFromOfficialFloors
                    ? {
                        source: 'official_floor_count_derived',
                        status: 'estimated',
                        value: visibleEstimatedHeight
                    }
                    : (fieldSources.height_m || {
                        source: heightData?.height_source || heightData?.source || 'height_unverified',
                        status: 'estimated',
                        value: visibleEstimatedHeight
                    });
        }
        const buildingHeightSource = hasVerifiedHeight
            ? (officialFootprintExplicitHeight !== null
                ? (officialFootprint?.source || footprintSource || 'official_height')
                : (heightData?.height_source || heightData?.source || 'official_height'))
            : heightEstimatedFromOfficialFloors
                ? 'official_floor_count_derived'
                : (heightData?.height_source || heightData?.source || 'height_unverified');
        const providedHeightReceipt = heightData?.verified_height_receipt?.kind === 'official_building_height'
            ? heightData.verified_height_receipt
            : (heightData?.receipt?.kind === 'official_building_height' ? heightData.receipt : null);
        const verifiedHeightReceipt = verifiedHeightM !== null && providedHeightReceipt
            ? providedHeightReceipt
            : null;
        const officialDisplayName = buildOfficialDisplayName(
            officialFootprint?.name
            || footprintDisplayName
            || footprintData?.properties?.buld_nm
            || footprintData?.properties?.name,
            footprintData?.properties?.buld_nm_dc
        );

        return {
            ...(heightData || {}),
            footprint: footprintData || null,
            selection_id: selectionId,
            official_building_id: officialBuildingId,
            geometry_receipt: geometryReceipt,
            feature_info: normalizedClick || null,
            feature_info_source: clickSource || null,
            display_name: hasOfficialFootprintData
                ? (officialDisplayName || officialFootprintName || normalizedClick?.building_name || clickBuilding?.name || footprintData?.properties?.name || null)
                : (clickHasOfficialBuildingContext ? (normalizedClick?.building_name || clickBuilding?.name || null) : null),
            name: hasOfficialFootprintData
                ? (officialDisplayName || officialFootprintName || normalizedClick?.building_name || clickBuilding?.name || footprintData?.properties?.name || heightData?.name || null)
                : (clickHasOfficialBuildingContext
                    ? (normalizedClick?.building_name || clickBuilding?.name || heightData?.name || '선택된 건물')
                    : (selectionKind === 'road'
                        ? (normalizedClick?.road_name || normalizedClick?.name || '도로명 미상')
                        : (hasBuildingContext ? '선택된 건물' : (normalizedClick?.name || '미상 건물')))),
            address: officialFootprintAddress
                || (normalizedClick?.building_name ? `🏢 ${normalizedClick.building_name}` : null)
                || normalizedClick?.address
                || null,
            geometry,
            estimated_height_m: visibleEstimatedHeight,
            estimated_floors: visibleEstimatedFloors,
            zoning_type: zoningType,
            building_source: buildingSource,
            building_profile_source: buildingProfileSource,
            building_source_chain: sourceChain,
            building_confidence: confidence,
            source: buildingSource,
            source_chain: sourceChain,
            profile_source: buildingProfileSource,
            confidence,
            isMeasured,
            verified_height_available: hasVerifiedHeight,
            verified_height_m: verifiedHeightM,
            verified_height_source: verifiedHeightM !== null ? buildingHeightSource : null,
            verified_height_receipt: verifiedHeightReceipt,
            height_estimated_from_official_floors: heightEstimatedFromOfficialFloors,
            building_height_source: buildingHeightSource,
            height_source: buildingHeightSource,
            field_sources: fieldSources,
            has_high_confidence_estimate: hasHighConfidenceEstimate,
            isLowConfidenceEstimate,
            provenance_label: provenanceLabel,
            render_source: hasOfficialGeometryReceipt ? footprintSource : buildingSource,
            render_policy: hasOfficialGeometryReceipt
                ? 'official_footprint'
                : (footprintAvailable ? 'fallback_footprint_unrendered' : 'no_official_footprint'),
            official_footprint_available: hasOfficialFootprintData,
            official_geometry_receipt: hasOfficialGeometryReceipt,
            official_footprint_source: hasOfficialFootprintData ? (officialFootprint?.source_origin || footprintData?.official_footprint_source || footprintData?.source_origin || footprintSource) : null,
            official_footprint_properties: officialFootprint?.raw || (hasOfficialFootprintData ? footprintData?.properties || null : null),
            official_selection_match: hasOfficialFootprintData,
            official_selection_distance_m: footprintDistanceM,
            official_building_data: hasOfficialFootprintData || clickHasOfficialBuildingContext
        };
    };

    const haversineMeters = (lat1, lon1, lat2, lon2) => {
        const toRad = (deg) => deg * Math.PI / 180;
        const dLat = toRad(lat2 - lat1);
        const dLon = toRad(lon2 - lon1);
        const a = Math.sin(dLat / 2) ** 2
            + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
        return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    };

    const getFeatureOuterRing = (feature) => {
        if (!feature || !feature.geometry) return null;
        if (feature.geometry.type === 'Polygon') return feature.geometry.coordinates?.[0] || null;
        if (feature.geometry.type === 'MultiPolygon') return feature.geometry.coordinates?.[0]?.[0] || null;
        return null;
    };

    const getRingCentroid = (ring) => {
        if (!Array.isArray(ring) || ring.length === 0) return null;
        let area = 0;
        let cx = 0;
        let cy = 0;

        for (let i = 0; i < ring.length - 1; i++) {
            const [x1, y1] = ring[i];
            const [x2, y2] = ring[i + 1];
            const cross = x1 * y2 - x2 * y1;
            area += cross;
            cx += (x1 + x2) * cross;
            cy += (y1 + y2) * cross;
        }

        if (Math.abs(area) < 1e-12) {
            const sum = ring.reduce((acc, point) => ({ lon: acc.lon + point[0], lat: acc.lat + point[1] }), { lon: 0, lat: 0 });
            return { lon: sum.lon / ring.length, lat: sum.lat / ring.length };
        }

        area *= 0.5;
        return {
            lon: cx / (6 * area),
            lat: cy / (6 * area)
        };
    };

    const estimateRingAreaSqm = (ring) => {
        if (!Array.isArray(ring) || ring.length < 4) return 0;
        const centroid = getRingCentroid(ring);
        if (!centroid) return 0;

        const metersCoords = ring.map(([ringLon, ringLat]) => {
            const x = (ringLon - centroid.lon) * 111320 * Math.cos(centroid.lat * Math.PI / 180);
            const y = (ringLat - centroid.lat) * 110540;
            return [x, y];
        });

        let area = 0;
        for (let i = 0; i < metersCoords.length - 1; i++) {
            const [x1, y1] = metersCoords[i];
            const [x2, y2] = metersCoords[i + 1];
            area += x1 * y2 - x2 * y1;
        }
        return Math.abs(area) / 2;
    };

    const inferBuildingLevels = (tags = {}, areaSqm = 0) => {
        const explicitLevels = toFiniteNumber(tags['building:levels']);
        if (explicitLevels) return Math.max(1, Math.round(explicitLevels));

        const name = String(tags.name || tags['name:ko'] || '').trim();
        const buildingType = String(tags.building || '').trim();

        if (name.includes('아파트') || name.includes('오피스텔') || name.includes('주상복합') || buildingType === 'apartments') {
            if (areaSqm >= 1200) return 25;
            if (areaSqm >= 700) return 20;
            if (areaSqm >= 350) return 15;
            return 12;
        }

        if (name.includes('상가') || buildingType === 'commercial' || buildingType === 'retail') {
            return areaSqm >= 800 ? 8 : 5;
        }

        if (buildingType === 'office' || name.includes('오피스') || name.includes('타워')) {
            return areaSqm >= 1000 ? 14 : 8;
        }

        if (buildingType === 'school' || buildingType === 'hospital') return 5;
        if (buildingType === 'industrial' || buildingType === 'warehouse') return 2;
        if (buildingType === 'detached' || buildingType === 'house') return 2;

        if (areaSqm >= 1500) return 10;
        if (areaSqm >= 600) return 6;
        return 3;
    };

    const inferFloorHeight = (tags = {}) => {
        const buildingType = String(tags.building || '').trim();
        const name = String(tags.name || tags['name:ko'] || '').trim();
        if (buildingType === 'commercial' || buildingType === 'office' || name.includes('오피스')) return 3.9;
        if (buildingType === 'industrial' || buildingType === 'warehouse') return 4.5;
        return 3.3;
    };

    const getBuildingRenderProfile = (feature, focusLat, focusLon) => {
        const ring = getFeatureOuterRing(feature);
        const centroid = getRingCentroid(ring);
        const areaSqm = estimateRingAreaSqm(ring);
        const tags = feature.properties || {};
        const explicitHeight = toFiniteNumber(tags.height);
        const inferredLevels = inferBuildingLevels(tags, areaSqm);
        const renderHeight = roundToOne(explicitHeight || inferredLevels * inferFloorHeight(tags) || 9.9) || 9.9;
        const distanceToFocus = (centroid && focusLat !== null && focusLon !== null)
            ? haversineMeters(centroid.lat, centroid.lon, focusLat, focusLon)
            : Infinity;

        return {
            ring,
            centroid,
            areaSqm,
            explicitHeight,
            inferredLevels,
            renderHeight,
            distanceToFocus
        };
    };

    const medianOf = (values = []) => {
        const nums = values.filter(value => Number.isFinite(Number(value))).map(Number).sort((a, b) => a - b);
        if (nums.length === 0) return null;
        const mid = Math.floor(nums.length / 2);
        if (nums.length % 2 === 1) return nums[mid];
        return (nums[mid - 1] + nums[mid]) / 2;
    };

    const isHighConfidenceRenderSource = (source = '', confidence = null) => {
        const normalized = String(source || '').toLowerCase();
        if (normalized.includes('osm height') || normalized.includes('osm 실측') || normalized.includes('vworld') || normalized.includes('footprint')) return true;
        if (normalized.includes('주변 건물 보강')) return true;
        return confidence !== null && Number(confidence) >= 0.7;
    };

    const propagateContextBuildingHeights = (features = []) => {
        const references = features.filter(feature => {
            const props = feature.properties || {};
            return isHighConfidenceRenderSource(props.render_source, props.height_confidence)
                && Number.isFinite(Number(props.render_height))
                && Number(props.render_height) > 0
                && Number.isFinite(Number(props.centroid_lat))
                && Number.isFinite(Number(props.centroid_lon));
        });

        if (references.length === 0) return features;

        features.forEach(feature => {
            const props = feature.properties || {};
            const currentSource = String(props.render_source || '');
            if (isHighConfidenceRenderSource(currentSource, props.height_confidence)) return;
            if (!Number.isFinite(Number(props.centroid_lat)) || !Number.isFinite(Number(props.centroid_lon))) return;

            const buildingType = String(props.building || '');
            const area = Number(props.footprint_area_sqm || 0);
            const neighbors = references.filter(ref => {
                const refProps = ref.properties || {};
                const distance = haversineMeters(
                    Number(props.centroid_lat),
                    Number(props.centroid_lon),
                    Number(refProps.centroid_lat),
                    Number(refProps.centroid_lon)
                );
                if (distance > 120) return false;

                const refType = String(refProps.building || '');
                const sameType = buildingType && refType ? buildingType === refType : true;
                const sameApartmentFamily = /apartments|residential/.test(buildingType) && /apartments|residential/.test(refType);
                const areaDiffRatio = area > 0 && Number(refProps.footprint_area_sqm || 0) > 0
                    ? Math.abs(area - Number(refProps.footprint_area_sqm || 0)) / Math.max(area, Number(refProps.footprint_area_sqm || 0))
                    : 0.4;

                return (sameType || sameApartmentFamily) && areaDiffRatio <= 0.45;
            });

            if (neighbors.length === 0) return;

            const closeNeighbor = neighbors.some(ref => {
                const refProps = ref.properties || {};
                return haversineMeters(
                    Number(props.centroid_lat),
                    Number(props.centroid_lon),
                    Number(refProps.centroid_lat),
                    Number(refProps.centroid_lon)
                ) <= 60;
            });

            if (neighbors.length < 2 && !closeNeighbor) return;

            const medianHeight = medianOf(neighbors.map(ref => ref.properties?.render_height));
            const medianFloors = medianOf(neighbors.map(ref => ref.properties?.estimated_floors));
            if (!medianHeight) return;

            props.render_height = roundToOne(medianHeight) || props.render_height;
            if (medianFloors) props.estimated_floors = Math.max(1, Math.round(medianFloors));
            props.render_source = '주변 유사 건물 보정';
            props.height_confidence = Math.max(Number(props.height_confidence || 0), neighbors.length >= 3 ? 0.78 : 0.72);
        });

        return features;
    };

    function crossingMarkers(elements, lat, lon) {
        return elements.filter(node => node?.type === 'node'
            && ['traffic_signals', 'crossing'].includes(node.tags?.highway)
            && Number.isFinite(node.lat) && Number.isFinite(node.lon)
            && Math.abs(node.lat - lat) <= 0.005 && Math.abs(node.lon - lon) <= 0.005
        ).map(node => ({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [node.lon, node.lat] },
            properties: { type: node.tags.highway, color: node.tags.highway === 'traffic_signals' ? '#ef4444' : '#f97316' }
        }));
    }

    function stationProfileNotes(evaluation) {
        if (evaluation?.source !== 'backend') return []
        const notes = []
        for (const [kind, p] of [['연직바람', evaluation.wind_profiler_profile], ['레윈존데', evaluation.upper_air_profile]]) {
            if (p?.reference_only !== true || p.stale_cache !== false || !Number.isInteger(p.station_id)
                || !Number.isInteger(p.layer_count) || p.layer_count < 1 || !/^\d{12}$/.test(p.observed_at_utc)
                || !Number.isFinite(p.min_height_m) || p.min_height_m < 0
                || !Number.isFinite(p.max_height_m) || p.max_height_m < p.min_height_m) continue
            const time = String(p.observed_at_utc).replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3 $4:$5')
            const distance = Number.isFinite(p.distance_km) && p.distance_km >= 0 ? ' · ' + p.distance_km.toFixed(1) + ' km' : ''
            const range = p.min_height_m === p.max_height_m ? p.min_height_m : p.min_height_m + '~' + p.max_height_m
            notes.push(kind + ' · ' + (p.station_name || p.station_id) + distance + ' · ' + time + ' UTC · ' + p.layer_count + '개 층 (' + range + ' m)')
        }
        return notes
    }

    function stationWindRows(evaluation) {
        if (evaluation?.source !== 'backend' || !Array.isArray(evaluation.profile_layers)) return []
        return evaluation.profile_layers.filter(row => {
            const sonde = row?.source === 'kma_radiosonde' && row.height_field === 'GH'
            const profiler = row?.source === 'kma_wind_profiler' && row.height_field === 'HT' && row.qc === 1
            if ((!sonde && !profiler) || row.reference_only !== true) return false
            const station = sonde ? evaluation.upper_air_profile : evaluation.wind_profiler_profile
            return station?.reference_only === true && station.stale_cache === false
                && Number.isInteger(row.station_id) && row.station_id === station.station_id
                && /^\d{12}$/.test(row.observed_at_utc) && row.observed_at_utc === station.observed_at_utc
                && Number.isFinite(row.height_m) && row.height_m >= 0 && row.height_m <= 200
                && Number.isFinite(row.wind_speed_mps) && row.wind_speed_mps >= 0
                && Number.isFinite(row.wind_direction_deg) && row.wind_direction_deg >= 0 && row.wind_direction_deg <= 360
        }).map(row => {
            const time = row.observed_at_utc.replace(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/, '$1-$2-$3 $4:$5')
            const kind = row.height_field === 'GH' ? '레윈존데' : '연직바람'
            return { ...row, caption: kind + ' · ' + (row.station_name || row.station_id) + ' · ' + time + ' UTC' }
        })
    }

    const metersToLatLonOffset = (lat, lon, eastMeters, northMeters) => {
        const latRad = Number(lat) * Math.PI / 180;
        const safeCos = Math.max(0.000001, Math.abs(Math.cos(latRad)));
        const deltaLat = Number(northMeters || 0) / 110540;
        const deltaLon = Number(eastMeters || 0) / (111320 * safeCos);
        return [Number(lon) + deltaLon, Number(lat) + deltaLat];
    };

    const estimateFallbackFootprintHalfSize = (heightMeters = 0, options = {}) => {
        const height = Math.max(0, Number(heightMeters) || 0);
        const floors = Math.max(0, Number(options.estimated_floors ?? options.floors ?? 0) || 0);
        const zoningText = String(options.zoning_type || options.building || options.name || '').toLowerCase();
        const baseMeters = Number(options.baseMeters || 12);
        const footprintScale = Number(options.footprintScale || 1);

        let size = baseMeters + (height * 0.28) + (floors * 0.55);
        if (/apartments|residential|apartment|주거/.test(zoningText)) size += 8;
        if (/office|commercial|retail|상업/.test(zoningText)) size += 4;
        if (/school|hospital|institution|교육|의료/.test(zoningText)) size += 3;

        return Math.max(8, Math.round(size * footprintScale));
    };

    const buildFallbackFootprintRing = (lat, lon, halfWidthMeters, halfDepthMeters = null) => {
        const halfWidth = Math.max(8, Number(halfWidthMeters) || 18);
        const halfDepth = Math.max(8, Number(halfDepthMeters ?? halfWidthMeters) || halfWidth);
        const ring = [
            metersToLatLonOffset(lat, lon, -halfWidth, -halfDepth),
            metersToLatLonOffset(lat, lon, halfWidth, -halfDepth),
            metersToLatLonOffset(lat, lon, halfWidth, halfDepth),
            metersToLatLonOffset(lat, lon, -halfWidth, halfDepth)
        ].map(([ringLon, ringLat]) => [Number(ringLon.toFixed(7)), Number(ringLat.toFixed(7))]);
        ring.push([...ring[0]]);
        return ring;
    };

    const buildFallbackBuildingFeature = (lat, lon, options = {}) => {
        const height = roundToOne(options.heightMeters ?? options.height ?? options.estimated_height_m ?? 18) || 18;
        const floorsRaw = options.estimated_floors ?? options.floors;
        const floors = Number.isFinite(Number(floorsRaw))
            ? Math.max(1, Math.round(Number(floorsRaw)))
            : Math.max(1, Math.round(height / 3.3));
        const halfWidth = estimateFallbackFootprintHalfSize(height, options);
        const halfDepth = Math.max(8, Math.round(halfWidth * Number(options.footprintAspect || 1.12)));
        const ring = Array.isArray(options.ring) && options.ring.length >= 4
            ? (() => {
                const nextRing = options.ring.map(coord => [Number(coord[0]), Number(coord[1])]);
                const first = nextRing[0];
                const last = nextRing[nextRing.length - 1];
                if (!last || first[0] !== last[0] || first[1] !== last[1]) nextRing.push([...first]);
                return nextRing;
            })()
            : buildFallbackFootprintRing(lat, lon, halfWidth, halfDepth);
        const centroid = getRingCentroid(ring);
        const areaSqm = estimateRingAreaSqm(ring);
        const renderSource = String(options.render_source || options.source || 'API fallback footprint');

        return {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [ring]
            },
            properties: {
                name: options.name || '추정 건물',
                height,
                render_height: roundToOne(options.render_height ?? height) || height,
                estimated_floors: floors,
                render_source: renderSource,
                source: String(options.source || 'fallback-footprint'),
                zoning_type: options.zoning_type || null,
                confidence: Number.isFinite(Number(options.confidence)) ? Number(options.confidence) : 0.4,
                generated_fallback: true,
                context_tier: Number.isFinite(Number(options.context_tier)) ? Number(options.context_tier) : 2,
                footprint_area_sqm: Math.round(areaSqm || 0),
                centroid_lat: centroid?.lat ?? Number(lat),
                centroid_lon: centroid?.lon ?? Number(lon),
                fallback_radius_m: halfWidth
            }
        };
    };

    const buildFallbackBuildingCollections = (lat, lon, options = {}) => {
        const mainFeature = buildFallbackBuildingFeature(lat, lon, {
            ...options,
            context_tier: Number.isFinite(Number(options.context_tier)) ? Number(options.context_tier) : 3
        });

        const contextFeature = buildFallbackBuildingFeature(lat, lon, {
            ...options,
            heightMeters: Math.max(6, Number(mainFeature.properties.render_height || mainFeature.properties.height || 18) * 0.78),
            estimated_floors: Math.max(1, Math.round(Number(mainFeature.properties.estimated_floors || 1) * 0.75)),
            render_height: Math.max(6, Number(mainFeature.properties.render_height || mainFeature.properties.height || 18) * 0.78),
            footprintScale: Number(options.contextFootprintScale || 1.22),
            footprintAspect: Number(options.contextFootprintAspect || 1.08),
            context_tier: Number.isFinite(Number(options.context_tier)) ? Number(options.context_tier) : 1,
            name: `${mainFeature.properties.name || '추정 건물'} 주변`,
            render_source: `${mainFeature.properties.render_source || 'API fallback footprint'} (context)`,
            source: String(options.contextSource || 'fallback-context-footprint')
        });

        return {
            enrichedGeojson: {
                type: 'FeatureCollection',
                features: [mainFeature]
            },
            contextGeojson: {
                type: 'FeatureCollection',
                features: [contextFeature]
            }
        };
    };

    // These layers are for map reading only. They never feed building or flight evidence.
    const referenceLayers = () => {
        const label = (id, sourceLayer, minzoom, layout, color, filter) => ({
            id, type: 'symbol', source: 'reference-map', 'source-layer': sourceLayer, minzoom,
            ...(filter ? { filter } : {}),
            layout: {
                visibility: 'none', 'text-font': ['Noto Sans Regular'],
                'text-field': ['coalesce', ['get', 'name:ko'], ['get', 'name'], ''],
                'text-size': 13, 'text-padding': 5, ...layout
            },
            paint: { 'text-color': color, 'text-halo-color': '#102030', 'text-halo-width': 1.6 }
        });
        const districtClasses = ['in', ['get', 'class'], ['literal', ['borough', 'suburb', 'quarter', 'neighbourhood']]];
        return {
            road_names: [
                label('ref-road', 'transportation_name', 12, {
                    'symbol-placement': 'line', 'symbol-spacing': 320, 'text-pitch-alignment': 'viewport'
                }, '#fff5c2'),
                label('ref-place', 'place', 6, { 'text-size': 15 }, '#ffffff', ['!', districtClasses])
            ],
            admin_zones: [
                {
                    id: 'ref-boundary', type: 'line', source: 'reference-map', 'source-layer': 'boundary',
                    layout: { visibility: 'none' }, minzoom: 7,
                    paint: { 'line-color': '#efc1ff', 'line-width': 2.5, 'line-dasharray': [3, 2] }
                },
                label('ref-district', 'place', 11, { 'text-size': 14 }, '#fadcff', districtClasses)
            ],
            trail_names: [{
                id: 'ref-path', type: 'line', source: 'reference-map', 'source-layer': 'transportation',
                filter: ['all', ['==', ['get', 'class'], 'path'],
                    ['in', ['get', 'subclass'], ['literal', ['path', 'footway', 'steps']]]],
                layout: { visibility: 'none' }, minzoom: 14,
                paint: { 'line-color': '#9afac0', 'line-width': 1.7, 'line-opacity': 0.85, 'line-dasharray': [2, 2] }
            }],
            building_names: [{
                id: 'ref-building', type: 'symbol', source: 'analyzed-building-target',
                layout: {
                    visibility: 'none', 'text-font': ['Noto Sans Regular'], 'text-size': 15,
                    'text-field': ['get', 'registryName'], 'text-anchor': 'bottom', 'text-offset': [0, -2.5],
                    'text-allow-overlap': true
                },
                paint: { 'text-color': '#b9f7ff', 'text-halo-color': '#062033', 'text-halo-width': 2 }
            }]
        };
    };

    const mapLayerSource = (key, view, status, native, verifiedName, tiles) => {
        if (native) return 'native-shared';
        if (view === '2d' && status === 'available') return 'available';
        if (key === 'building_names') return verifiedName ? 'registry' : 'no-name';
        return tiles;
    };

    const weatherGaps = (fields) => {
        const names = { VS: '시정', GST_WS: '돌풍속', WS: '풍속', WD: '풍향', TA: '기온', HM: '상대습도' };
        return Array.isArray(fields) ? [...new Set(fields)].filter(k => Object.hasOwn(names, k)).map(k => names[k]).join('·') : '';
    };

    window.AppUtils = {
        referenceLayers, mapLayerSource, weatherGaps,
        toFiniteNumber,
        roundToOne,
        formatNumber,
        normalizeBearingDifference,
        inferWindAlignment,
        normalizeDecisionForDisplay,
        judgmentSeverity,
        buildOperationalStageState,
        calculateRouteBearing,
        getEstimateDescriptor,
        normalizeSourceChain,
        combineSourceChains,
        formatSourceChain,
        resolveBuildingConfidence,
        getOfficialBuilding3DReceiptState,
        normalizeClickFeatureInfo,
        evaluatedMeasurements,
        selectedBuilding,
        buildBuildingProvenance,
        haversineMeters,
        getFeatureOuterRing,
        getRingCentroid,
        estimateRingAreaSqm,
        inferBuildingLevels,
        inferFloorHeight,
        getBuildingRenderProfile,
        metersToLatLonOffset,
        estimateFallbackFootprintHalfSize,
        buildFallbackFootprintRing,
        buildFallbackBuildingFeature,
        buildFallbackBuildingCollections,
        medianOf,
        isHighConfidenceRenderSource,
        propagateContextBuildingHeights,
        stationWindRows, stationProfileNotes,
        crossingMarkers
    };
    window.formatNumber = formatNumber;
})();
