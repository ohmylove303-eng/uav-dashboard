export function selectionAt(lat, lon) {
    return { lat, lon, selection_id: crypto.randomUUID() }
}

export function selectionQuery({ lat, lon, selection_id }) {
    return new URLSearchParams({ lat, lon, selection_id }).toString()
}

export function evaluationBody(place, inputs) {
    const result = { latitude: place.lat, longitude: place.lon, selection_id: place.selection_id }
    for (const key of ['wind_alignment', 'mission_altitude', 'no_fly_zone', 'crowd_area',
        'gps_locked', 'glonass_locked', 'drone_model']) {
        if (inputs[key] !== undefined) result[key] = inputs[key]
    }
    return result
}

export function matchesEvaluation(data, place) {
    if (data?.selection_id !== place.selection_id || data?.source !== 'backend'
        || data.location?.lat !== place.lat || data.location?.lon !== place.lon) return false
    if (data.final_judgment === 'HOLD') return true
    return ['GO', 'RESTRICT', 'NO_GO', 'NO-GO'].includes(data.final_judgment)
        && data.official_available === true && data.stale_cache === false
        && typeof data.correlation_id === 'string' && data.correlation_id.length > 0
}

export function verifiedBuilding(data, place) {
    return data?.selection_id === place.selection_id && data.official_available === true
        && data.building_selection?.selection_id === place.selection_id
        && data.building_selection.status === 'official_verified'
        && Number.isFinite(data.estimated_height_m) && data.estimated_height_m > 0
}

export function selectedSite(place, building, evaluation) {
    // The evaluation is a fresh server snapshot. Never mix it with a previous height lookup.
    const source = evaluation || building
    const site = source?.building_selection
    if (source?.selection_id !== place.selection_id || site?.selection_id !== place.selection_id) return null
    const height = evaluation ? evaluation.building_evidence?.height_m : building.estimated_height_m
    const verified = evaluation ? evaluation.building_evidence?.official_available === true
        && evaluation.building_evidence?.selection_id === place.selection_id : verifiedBuilding(building, place)
    const shape = site.official_footprint_receipt
    const title = site.official_registry_receipt
    if (!verified || site.status !== 'official_verified' || !(height > 0)
        || !Number.isFinite(site.fields?.height_m) || Math.abs(site.fields.height_m - height) > 0.051
        || !site.bd_mgt_sn || title?.bd_mgt_sn !== site.bd_mgt_sn || !title.record_id
        || title.kind !== 'molit_building_hub_title' || shape?.kind !== 'verified_building_footprint'
        || shape.point_inside !== true || !Array.isArray(shape.geometry) || shape.geometry.length < 4
        || !shape.geometry.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite)
            && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90)) return null
    const start = shape.geometry[0]
    const end = shape.geometry.at(-1)
    if (start[0] !== end[0] || start[1] !== end[1]) return null
    return { ...site.fields, ring: shape.geometry.map(([lon, lat]) => [lat, lon]) }
}

export function displayWeather(data, place, now = Date.now()) {
    if (data?.selection_id !== place.selection_id) return null
    if (data.official_available === true && data.weather_evidence?.authoritative === true
        && data.weather_evidence.selection_id === place.selection_id && !data.weather?.stale_cache) {
        return { ...data.weather, reference: false }
    }
    const obs = data.reference_observation
    const age = now - Date.parse(obs?.observed_at_utc)
    const reason = data.reason || 'weather_unavailable'
    const minute = obs?.source === 'kma_minute_table'
    const labels = { VS: '시정', GST_WS: '돌풍속', WS: '풍속', WD: '풍향', TA: '기온', HM: '상대습도' }
    const gaps = Array.isArray(data.weather?.missing_fields)
        ? [...new Set(data.weather.missing_fields)].filter(k => Object.hasOwn(labels, k)).map(k => labels[k]).join('·') : ''
    const maxAge = minute ? 900000 : 3600000
    const directionValid = minute ? /^(?:[동서남북]{1,3}|정온)$/.test(obs.wind_direction_label)
        : Number.isFinite(obs?.wind_direction_deg)
    if (!(age >= 0 && age < maxAge && Number.isFinite(obs?.wind_speed_mps)
        && directionValid && Number.isFinite(obs.distance_km) && obs.distance_km >= 0 && obs.distance_km <= 50
        && obs.station_name)) return { unavailable: true, reason }
    const gust = obs.gust_observation
    const sameStation = Number.isInteger(gust?.station_id)
        && [String(gust.station_id), '0-20000-0-47' + String(gust.station_id).padStart(3, '0')].includes(String(obs.station_id))
    const measured = sameStation && gust.sample_count === 60
        && ((minute && gust.status === 'verified' && gust.source === 'kma_aws_wss')
            || (gust.status === 'reference_only' && gust.source === 'kma_aws_public_wss'))
        && gust.end_utc === obs.observed_at_utc && Number.isFinite(Date.parse(gust.peak_utc))
        && Number.isFinite(gust.speed_mps) && gust.speed_mps >= 0 && gust.speed_mps < 150
    return {
        ...(measured ? { gust_speed: gust.speed_mps, gust_observation: gust } : {}),
        minute, maxAge, gaps, asos: obs.source === 'kma_asos_hourly', direction_label: minute ? obs.wind_direction_label : null,
        reference: true, reason, station: obs.station_name, distance: obs.distance_km,
        observed: obs.observed_at_utc, wind_speed: obs.wind_speed_mps,
        wind_direction: obs.wind_direction_deg, visibility: obs.visibility_km, temperature: obs.temperature_c,
    }
}

export function formatNumber(value, digits = 1) {
    if (value == null || typeof value === 'boolean' || String(value).trim() === '') return '—'
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed.toFixed(digits) : '—'
}

export function stationProfileNotes(evaluation) {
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

export function stationWindRows(evaluation) {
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
