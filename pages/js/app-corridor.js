(function () {
    const create = ({
        inferWindAlignment,
        normalizeDecisionForDisplay,
        judgmentSeverity,
        calculateRouteBearing,
        buildOperationalStageState,
        evaluateFlightLocally
    }) => {
        const pointDistanceMeters = (startPoint, endPoint) => {
            const dy = (endPoint.lat - startPoint.lat) * 111000;
            const dx = (endPoint.lon - startPoint.lon) * 88000 * Math.cos(startPoint.lat * Math.PI / 180);
            return Math.sqrt(dy * dy + dx * dx);
        };

        const buildSamplePoints = (allPoints, segmentCount) => {
            let totalDist = 0;
            for (let i = 0; i < allPoints.length - 1; i++) {
                totalDist += pointDistanceMeters(allPoints[i], allPoints[i + 1]);
            }

            const samplePoints = [];
            for (let i = 0; i < segmentCount; i++) {
                const t = (i + 0.5) / segmentCount;
                let cumDist = 0;
                const targetDist = totalDist * t;
                for (let j = 0; j < allPoints.length - 1; j++) {
                    const segDist = pointDistanceMeters(allPoints[j], allPoints[j + 1]);
                    if (cumDist + segDist >= targetDist) {
                        const ratio = segDist > 0 ? (targetDist - cumDist) / segDist : 0;
                        const segmentBearing = calculateRouteBearing(allPoints[j], allPoints[j + 1]);
                        samplePoints.push({
                            lat: allPoints[j].lat + (allPoints[j + 1].lat - allPoints[j].lat) * ratio,
                            lon: allPoints[j].lon + (allPoints[j + 1].lon - allPoints[j].lon) * ratio,
                            bearing: segmentBearing
                        });
                        break;
                    }
                    cumDist += segDist;
                }
            }

            return { samplePoints, totalDist };
        };

        const createSelectionId = () => {
            if (typeof globalThis.crypto?.randomUUID === 'function') {
                return globalThis.crypto.randomUUID();
            }
            const bytes = new Uint8Array(16);
            globalThis.crypto?.getRandomValues?.(bytes);
            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;
            const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
            return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        };

        const sortRoutes = (routes = []) => {
            const order = { low: 0, medium: 1, high: 2, hold: 3 };
            routes.sort((a, b) => {
                if (judgmentSeverity(a.worstJudgment) !== judgmentSeverity(b.worstJudgment)) {
                    return judgmentSeverity(a.worstJudgment) - judgmentSeverity(b.worstJudgment);
                }
                if (order[a.risk] !== order[b.risk]) return order[a.risk] - order[b.risk];
                const aScore = Number.isFinite(Number(a.riskScore)) ? Number(a.riskScore) : Number.POSITIVE_INFINITY;
                const bScore = Number.isFinite(Number(b.riskScore)) ? Number(b.riskScore) : Number.POSITIVE_INFINITY;
                return aScore - bScore || a.distance - b.distance;
            });

            routes.forEach((route) => {
                route.recommended = false;
                route.recommendation = '추천 대상에서 제외된 경로입니다.';
                if (route.analysisStatus !== 'verified') {
                    route.recommendation = '공식 건물·이격폭·기상 근거가 완성되지 않아 경로 추천을 보류합니다.';
                }
            });
            const recommendedRoute = routes.find((route) =>
                route.analysisStatus === 'verified' && route.worstJudgment === 'GO' && route.risk === 'low');
            if (recommendedRoute) {
                recommendedRoute.recommended = true;
                recommendedRoute.recommendation = '모든 구간의 판정이 GO인 저위험 후보입니다.';
            }
            return routes;
        };

        const generateMultipleRoutes = async ({
            getCorridorMetrics,
            start,
            end,
            manualWaypoints = [],
            options = {}
        }) => {
            const routes = [];
            const baseLatDiff = end.lat - start.lat;
            const baseLonDiff = end.lon - start.lon;
            const segmentCount = Math.max(3, parseInt(options.segmentCount || 5, 10));
            const altitude = Math.max(10, parseInt(options.altitude || 50, 10));
            const currentWeather = options.currentWeather || null;
            const droneModel = options.droneModel || 'DJI Mavic 3';
            const gpsLocked = Number(options.gps_locked ?? 12);
            const glonassLocked = Number(options.glonass_locked ?? 6);

            const analyzeRoute = async ({ type, label, description, color, waypoints }) => {
                const injectedWaypoints = (manualWaypoints || []).filter(Boolean);
                const allPoints = [start, ...injectedWaypoints, ...waypoints, end];
                const { samplePoints, totalDist } = buildSamplePoints(allPoints, segmentCount);
                const metrics = await getCorridorMetrics(samplePoints);

                let maxWind = 0;
                let avgWind = 0;
                let fallbackCount = 0;
                let holdCount = 0;
                let restrictCount = 0;
                let noGoCount = 0;
                let worstJudgment = 'GO';
                let avgEffectiveGust = 0;
                let confidenceHits = 0;
                let verifiedCount = 0;
                let routeWeatherSource = null;
                const stageSnapshots = [];
                const blockerReasons = new Set();

                for (let idx = 0; idx < metrics.length; idx++) {
                    const m = metrics[idx];
                    const sample = samplePoints[idx];
                    if (!m || !sample) continue;
                    if (m.isFallback) fallbackCount += 1;
                    const selectionId = createSelectionId();
                    const windAlignment = inferWindAlignment(sample.bearing, currentWeather?.wind_direction ?? 0);
                    let localEval = null;
                    try {
                        localEval = await evaluateFlightLocally({
                            latitude: sample.lat,
                            longitude: sample.lon,
                            selection_id: selectionId,
                            building_height: 0,
                            street_width: 0,
                            wind_alignment: windAlignment,
                            mission_altitude: altitude,
                            no_fly_zone: false,
                            crowd_area: false,
                            gps_locked: gpsLocked,
                            glonass_locked: glonassLocked,
                            drone_model: droneModel
                        });
                    } catch (error) {
                        localEval = { final_judgment: 'HOLD', message: '평가 API 응답 미확인' };
                    }
                    if (localEval?.location?.lat !== sample.lat || localEval.location.lon !== sample.lon
                        || !Number.isFinite(localEval.weather?.gust_speed) || localEval.weather.gust_speed < 0) {
                        localEval = { final_judgment: 'HOLD', message: '구간 위치 또는 돌풍 자료 미확인' };
                    }
                    const stageState = buildOperationalStageState({
                        selectionId,
                        buildingEvidence: localEval?.building_evidence,
                        canyonEvidence: localEval?.canyon_evidence,
                        weatherEvidence: localEval?.weather_evidence,
                        evaluation: localEval
                    });
                    stageSnapshots.push(stageState);
                    stageState.prerequisites.forEach((item) => blockerReasons.add(`${item.stage}:${item.reason}`));
                    if (stageState.status === 'verified') {
                        verifiedCount += 1;
                        const localWind = Number(localEval?.ews || 0);
                        const effectiveGust = Number(localEval?.weather?.gust_speed || 0) * 1.3;
                        if (localWind > maxWind) maxWind = localWind;
                        avgWind += localWind;
                        avgEffectiveGust += effectiveGust;
                        confidenceHits += 1;
                        routeWeatherSource = localEval?.weather?.source || routeWeatherSource;
                    }
                    const displayJudgment = stageState.status === 'verified'
                        ? normalizeDecisionForDisplay(localEval?.final_judgment)
                        : 'HOLD';
                    if (displayJudgment === 'HOLD') holdCount += 1;
                    if (displayJudgment === 'RESTRICT') restrictCount += 1;
                    if (displayJudgment === 'NO-GO') noGoCount += 1;
                    if (judgmentSeverity(displayJudgment) > judgmentSeverity(worstJudgment)) {
                        worstJudgment = displayJudgment;
                    }
                }

                avgWind = confidenceHits ? avgWind / confidenceHits : 0;
                avgEffectiveGust = confidenceHits ? avgEffectiveGust / confidenceHits : 0;

                const routeVerified = metrics.length === segmentCount && samplePoints.length === segmentCount && verifiedCount === segmentCount;
                const fallbackPenalty = fallbackCount * 1.5;
                const judgmentPenalty = noGoCount * 3.2 + restrictCount * 1.4 + holdCount * 1.8;
                const gustPenalty = avgEffectiveGust * 0.12;
                const riskScore = routeVerified
                    ? parseFloat((maxWind + avgWind * 0.35 + fallbackPenalty + judgmentPenalty + gustPenalty).toFixed(2))
                    : null;
                const risk = !routeVerified ? 'hold' : ((worstJudgment === 'NO-GO' || riskScore >= 14) ? 'high' : ((worstJudgment === 'RESTRICT' || riskScore >= 9) ? 'medium' : 'low'));
                const reasons = [];
                if (manualWaypoints.filter(Boolean).length > 0) reasons.push(`사용자 경유지 ${manualWaypoints.filter(Boolean).length}개 반영`);
                reasons.push(`비행고도 ${altitude}m 반영`);
                reasons.push(`분석구간 ${segmentCount}개 샘플링`);
                if (routeWeatherSource) reasons.push(`검증 기상 소스 ${routeWeatherSource}`);
                if (fallbackCount > 0) reasons.push(`현장 데이터 ${fallbackCount}개 지점 fallback`);
                if (holdCount > 0) reasons.push(`정확 판정 보류 구간 ${holdCount}개`);
                if (restrictCount > 0) reasons.push(`제한 판단 구간 ${restrictCount}개`);
                if (noGoCount > 0) reasons.push(`비행금지 수준 구간 ${noGoCount}개`);
                if (!routeVerified) reasons.push(`공식 근거 완료 ${verifiedCount}/${segmentCount} 구간`);
                if (risk === 'low') reasons.push('도시풍 위험이 비교적 낮음');
                if (risk === 'medium') reasons.push('일부 구간에서 빌딩풍 영향이 관측됨');
                if (risk === 'high') reasons.push('빌딩풍/도로 협곡 영향이 큼');

                return {
                    type,
                    label,
                    description,
                    color,
                    waypoints: [...manualWaypoints.filter(Boolean), ...waypoints],
                    path: allPoints.map(pt => [pt.lon, pt.lat]),
                    distance: Math.round(totalDist),
                    time: Math.round(totalDist / 10 / 60 * 10) / 10,
                    maxWind: routeVerified ? parseFloat(maxWind.toFixed(1)) : null,
                    avgWind: routeVerified ? parseFloat(avgWind.toFixed(1)) : null,
                    effectiveGust: routeVerified ? parseFloat(avgEffectiveGust.toFixed(1)) : null,
                    risk,
                    riskScore,
                    reasons,
                    worstJudgment: routeVerified ? worstJudgment : 'HOLD',
                    weatherSource: routeWeatherSource,
                    analysisStatus: routeVerified ? 'verified' : 'hold',
                    verifiedSegments: verifiedCount,
                    totalSegments: segmentCount,
                    prerequisites: [...blockerReasons],
                    stageSnapshots
                };
            };

            routes.push(await analyzeRoute({
                type: 'direct',
                label: '직선 경로',
                description: '가장 짧지만 도시풍 리스크를 그대로 받습니다.',
                color: '#ef4444',
                waypoints: []
            }));

            const perpDist = Math.sqrt(baseLatDiff * baseLatDiff + baseLonDiff * baseLonDiff);
            if (perpDist > 0) {
                const perpLat = (-baseLonDiff / perpDist) * 0.0015;
                const perpLon = (baseLatDiff / perpDist) * 0.0015;
                const safeMid = { lat: (start.lat + end.lat) / 2 + perpLat, lon: (start.lon + end.lon) / 2 + perpLon };
                routes.push(await analyzeRoute({
                    type: 'safe',
                    label: '우회 경로',
                    description: '중간 지점을 옆으로 옮긴 비교 경로입니다.',
                    color: '#22c55e',
                    waypoints: [safeMid]
                }));
            }

            if (perpDist > 0) {
                const fastMid = {
                    lat: (start.lat + end.lat) / 2 + (baseLonDiff / perpDist) * 0.0005,
                    lon: (start.lon + end.lon) / 2 - (baseLatDiff / perpDist) * 0.0005
                };
                routes.push(await analyzeRoute({
                    type: 'fast',
                    label: '빠른 경로',
                    description: '이동거리를 크게 늘리지 않고 완만하게 우회합니다.',
                    color: '#eab308',
                    waypoints: [fastMid]
                }));
            }

            return sortRoutes(routes);
        };

        return { generateMultipleRoutes };
    };

    window.AppCorridor = { create };
})();
