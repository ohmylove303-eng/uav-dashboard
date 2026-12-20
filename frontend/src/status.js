const STATUS_WEIGHT = {
    GO: 0,
    RESTRICT: 1,
    'NO-GO': 2,
    NO_GO: 2
}

export function getStatusLabel(status) {
    return status === 'NO_GO' ? 'NO-GO' : status
}

export function projectCorridor(data) {
    const isDecision = status => Object.hasOwn(STATUS_WEIGHT, status)
    const verified = data.official_available === true && data.stale_cache !== true
        && isDecision(data.overall_judgment) && data.segments.length > 0
        && data.segments.every(segment => isDecision(segment.status))
        && getStatusLabel(data.overall_judgment) === getWorstStatus(data.segments.map(segment => segment.status))
    const recommend = verified && data.overall_judgment === 'GO'
    return {
        ...data,
        official_available: verified,
        overall_judgment: verified ? data.overall_judgment : 'HOLD',
        segments: verified ? data.segments : data.segments.map(segment => ({
            ...segment, status: 'HOLD', reason: data.reason || 'authoritative inputs unavailable'
        })),
        recommended_altitude: recommend ? data.recommended_altitude : null,
        alternative_route: recommend ? data.alternative_route : null
    }
}

export function getStatusColor(status) {
    switch (getStatusLabel(status)) {
        case 'GO': return '#22c55e'
        case 'RESTRICT': return '#eab308'
        case 'NO-GO': return '#ef4444'
        default: return '#64748b'
    }
}

export function getStatusEmoji(status) {
    switch (getStatusLabel(status)) {
        case 'GO': return '🟢'
        case 'RESTRICT': return '🟡'
        case 'NO-GO': return '🔴'
        default: return '⚪'
    }
}

export function getWorstStatus(statuses) {
    return statuses.map(getStatusLabel).reduce((worst, status) => (
        STATUS_WEIGHT[status] > STATUS_WEIGHT[worst] ? status : worst
    ), 'GO')
}
