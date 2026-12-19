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

export function displayWeather(data, place, now = Date.now()) {
    if (data?.selection_id !== place.selection_id) return null
    if (data.official_available === true && data.weather_evidence?.authoritative === true
        && data.weather_evidence.selection_id === place.selection_id && !data.weather?.stale_cache) {
        return { ...data.weather, reference: false }
    }
    const obs = data.reference_observation
    const age = now - Date.parse(obs?.observed_at_utc)
    const reason = data.reason || 'weather_unavailable'
    if (!(age >= 0 && age < 3600000 && Number.isFinite(obs?.wind_speed_mps)
        && Number.isFinite(obs.wind_direction_deg) && obs.distance_km >= 0 && obs.distance_km <= 50
        && obs.station_name)) return { unavailable: true, reason }
    return {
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
