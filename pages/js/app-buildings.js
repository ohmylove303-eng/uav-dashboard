(function () {
    const create = ({ buildingHeightLookupCache, visualizationHarness, fetchJsonWithApiFallback, fetchApiWithFallback }) => {
        const {
            toFiniteNumber,
            roundToOne,
            getEstimateDescriptor,
            getFeatureOuterRing,
            getRingCentroid,
            getBuildingRenderProfile,
            propagateContextBuildingHeights
        } = window.AppUtils || {};
        const fetchEstimatedBuildingData = async (lat, lon) => {
            const key = `${lat.toFixed(5)},${lon.toFixed(5)}`;
            if (buildingHeightLookupCache.has(key)) {
                return buildingHeightLookupCache.get(key);
            }

            try {
                const data = await fetchJsonWithApiFallback(`/api/building-height?lat=${lat}&lon=${lon}`, { cache: 'no-store' });
                buildingHeightLookupCache.set(key, data);
                return data;
            } catch (error) {
                console.warn('building height lookup failed:', error);
                buildingHeightLookupCache.set(key, null);
                return null;
            }
        };

        // Official footprint caching is server-owned; the browser only reads it.
        const persistFootprintCacheBestEffort = async () => {};
        const persistContextFootprintsBestEffort = async () => {};

        const enrichBuildingFeatureCollection = async (geojson, options = {}) => {
            if (!geojson || !Array.isArray(geojson.features)) {
                return { enrichedGeojson: geojson, contextGeojson: { type: 'FeatureCollection', features: [] } };
            }

            const focusLat = toFiniteNumber(options.focusLat);
            const focusLon = toFiniteNumber(options.focusLon);
            const contextRadiusM = options.contextRadiusM || visualizationHarness.contextRadiusM;
            const maxLookups = options.maxLookups || 10;

            const candidates = [];

            geojson.features.forEach((feature, index) => {
                const profile = getBuildingRenderProfile(feature, focusLat, focusLon);
                feature.properties = {
                    ...(feature.properties || {}),
                    height: profile.renderHeight,
                    render_height: profile.renderHeight,
                    estimated_floors: profile.inferredLevels,
                    render_source: profile.explicitHeight ? 'OSM height' : '기본 추정',
                    footprint_area_sqm: Math.round(profile.areaSqm || 0),
                    context_distance_m: Number.isFinite(profile.distanceToFocus) ? Math.round(profile.distanceToFocus) : null,
                    is_focus_context: Number.isFinite(profile.distanceToFocus) && profile.distanceToFocus <= contextRadiusM && profile.distanceToFocus >= 18,
                    context_tier: 0,
                    centroid_lat: profile.centroid?.lat ?? null,
                    centroid_lon: profile.centroid?.lon ?? null
                };

                if (feature.properties.is_focus_context && profile.centroid) {
                    const priorityBase = Math.max(0, contextRadiusM - profile.distanceToFocus);
                    const areaBoost = Math.min((profile.areaSqm || 0) / 20, 120);
                    const typeBoost = String(feature.properties.building || '').includes('apartments') ? 30 : 0;
                    candidates.push({
                        index,
                        lat: profile.centroid.lat,
                        lon: profile.centroid.lon,
                        priority: priorityBase + areaBoost + typeBoost,
                        hasMeasuredTags: !!(profile.explicitHeight || toFiniteNumber(feature.properties['building:levels']))
                    });
                }
            });

            const lookupTargets = candidates
                .filter(candidate => !candidate.hasMeasuredTags)
                .sort((a, b) => b.priority - a.priority)
                .slice(0, maxLookups);

            await Promise.all(lookupTargets.map(async (candidate) => {
                const estimated = await fetchEstimatedBuildingData(candidate.lat, candidate.lon);
                if (!estimated) return;

                const feature = geojson.features[candidate.index];
                const height = roundToOne(estimated.estimated_height_m);
                const floors = toFiniteNumber(estimated.estimated_floors);
                const estimateDescriptor = getEstimateDescriptor(estimated);

                if (estimateDescriptor.isReliable && height && height > 0) {
                    feature.properties.height = height;
                    feature.properties.render_height = height;
                    feature.properties.render_source = estimated.source || estimated.calc_basis || '주변 건물 보강';
                    feature.properties.height_confidence = estimateDescriptor.confidence;
                }

                if (estimateDescriptor.isReliable && floors && floors > 0) {
                    feature.properties.estimated_floors = Math.round(floors);
                } else if (!estimateDescriptor.isReliable) {
                    feature.properties.render_source = '저신뢰 추정 제외';
                }
            }));

            const contextFeatures = candidates
                .sort((a, b) => b.priority - a.priority)
                .map((candidate, orderIndex, arr) => {
                    const feature = geojson.features[candidate.index];
                    feature.properties.context_tier = arr.length > 0
                        ? Math.max(1, Math.ceil(((arr.length - orderIndex) / arr.length) * 3))
                        : 1;
                    return feature;
                });

            propagateContextBuildingHeights(contextFeatures);

            return {
                enrichedGeojson: geojson,
                contextGeojson: {
                    type: 'FeatureCollection',
                    features: contextFeatures
                }
            };
        };

        const getGeometryCenter = (ring) => {
            const centroid = getRingCentroid(ring);
            return centroid ? [centroid.lon, centroid.lat] : null;
        };

        return {
            fetchEstimatedBuildingData,
            persistFootprintCacheBestEffort,
            persistContextFootprintsBestEffort,
            enrichBuildingFeatureCollection,
            getGeometryCenter
        };
    };

    window.AppBuildings = { create };
})();
