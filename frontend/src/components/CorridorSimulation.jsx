import { useState, useCallback, useRef, useEffect } from 'react'
import { judgmentKo, labelKo, reasonKo } from '../korean'
import { getStatusColor, getStatusEmoji, projectCorridor } from '../status'
import MapView from './MapView'
import { fetchJson } from '../api'
import './CorridorSimulation.css'

const DRONE_TYPES = [
    'DJI Mini 3 Pro',
    'DJI Mavic 3',
    'DJI Matrice 300 RTK',
    'DJI Inspire 3',
    'Custom (Generic)'
]

function normalizeSourceChain(sourceChain) {
    if (Array.isArray(sourceChain)) {
        return sourceChain.map(item => String(item).trim()).filter(Boolean)
    }

    if (typeof sourceChain === 'string' && sourceChain.trim()) {
        return sourceChain
            .split(' + ')
            .map(item => item.trim())
            .filter(Boolean)
    }

    return []
}

function formatSourceChain(sourceChain) {
    const normalized = normalizeSourceChain(sourceChain)
    return normalized.length ? normalized.map(labelKo).join(' · ') : '-'
}

function CorridorSimulation({ apiBaseUrl = '' }) {
    // 출발/도착 위치
    const [pointA, setPointA] = useState(null)
    const [pointB, setPointB] = useState(null)
    const [selectingPoint, setSelectingPoint] = useState(null) // 'A', 'B', or null

    // 분석 결과
    const [analysis, setAnalysis] = useState(null)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState(null)

    // 설정
    const [settings, setSettings] = useState({
        altitude: 50,
        segmentCount: 5,
        droneType: 'DJI Mavic 3'
    })

    const pending = useRef(null)
    useEffect(() => {
        setAnalysis(null)
        setError(null)
        setLoading(false)
        return () => pending.current?.abort()
    }, [pointA, pointB, settings, apiBaseUrl])

    // 지도 클릭 핸들러
    const handleMapClick = useCallback((lat, lon) => {
        if (selectingPoint === 'A') {
            setPointA({ lat, lon })
            setSelectingPoint(null)
            setAnalysis(null)
        } else if (selectingPoint === 'B') {
            setPointB({ lat, lon })
            setSelectingPoint(null)
            setAnalysis(null)
        }
    }, [selectingPoint])

    // 경로 분석 실행
    const analyzeRoute = async () => {
        if (!pointA || !pointB) {
            setError('출발점과 도착점을 모두 선택해주세요')
            return
        }

        pending.current?.abort()
        const controller = new AbortController()
        pending.current = controller
        setAnalysis(null)
        setLoading(true)
        setError(null)

        try {
            const data = await fetchJson(apiBaseUrl, '/api/corridor-analysis', {
                method: 'POST',
                signal: controller.signal,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    point_a: pointA,
                    point_b: pointB,
                    altitude: settings.altitude,
                    segment_count: settings.segmentCount,
                    drone_type: settings.droneType
                })
            })

            if (controller.signal.aborted) return
            if (!Array.isArray(data.segments) || data.segments.length !== settings.segmentCount) {
                throw new Error('invalid_segments')
            }
            setAnalysis(projectCorridor(data))
        } catch {
            if (!controller.signal.aborted) setError('판단 보류 · 경로 분석 결과를 받지 못했습니다.')
        } finally {
            if (!controller.signal.aborted) setLoading(false)
        }
    }

    const displayJudgment = analysis?.official_available === true ? analysis.overall_judgment : 'HOLD'

    // 지도 센터 (선택된 지점 기준)
    const mapCenter = pointA || { lat: 37.5665, lon: 126.9780 }

    return (
        <div className="corridor-simulation">
            <div className="corridor-content">
                {/* 좌측: 지도 */}
                <section className="corridor-map-section">
                    <div className="map-header">
                        <h3>🗺️ 경로 설정</h3>
                        <p>지도에서 출발점과 도착점을 선택하세요</p>
                    </div>

                    <div className="point-selection">
                        <button
                            className={`point-btn ${selectingPoint === 'A' ? 'active' : ''} ${pointA ? 'selected' : ''}`}
                            onClick={() => setSelectingPoint('A')}
                        >
                            🅰️ 출발점 {pointA ? `(${pointA.lat.toFixed(4)}, ${pointA.lon.toFixed(4)})` : '(미선택)'}
                        </button>
                        <span className="arrow">→</span>
                        <button
                            className={`point-btn ${selectingPoint === 'B' ? 'active' : ''} ${pointB ? 'selected' : ''}`}
                            onClick={() => setSelectingPoint('B')}
                        >
                            🅱️ 도착점 {pointB ? `(${pointB.lat.toFixed(4)}, ${pointB.lon.toFixed(4)})` : '(미선택)'}
                        </button>
                    </div>

                    {selectingPoint && (
                        <div className="selection-hint">
                            👆 지도를 클릭하여 {selectingPoint === 'A' ? '출발점' : '도착점'}을 선택하세요
                        </div>
                    )}

                    <div className="map-wrapper" style={{ height: '400px' }}>
                        <MapView
                            lat={mapCenter.lat}
                            lon={mapCenter.lon}
                            onLocationSelect={handleMapClick}
                            pointA={pointA}
                            pointB={pointB}
                            showPrimaryMarker={false}
                        />
                    </div>
                </section>

                {/* 우측: 설정 및 결과 */}
                <section className="corridor-panel-section">
                    {/* 설정 */}
                    <div className="settings-panel">
                        <h3>⚙️ 비행 설정</h3>

                        <div className="setting-row">
                            <label>비행 고도:</label>
                            <input
                                type="number"
                                value={settings.altitude}
                                onChange={e => setSettings(s => ({ ...s, altitude: parseInt(e.target.value) }))}
                            /> m
                        </div>

                        <div className="setting-row">
                            <label>분석 구간 수:</label>
                            <select
                                value={settings.segmentCount}
                                onChange={e => setSettings(s => ({ ...s, segmentCount: parseInt(e.target.value) }))}
                            >
                                <option value={3}>3 구간</option>
                                <option value={5}>5 구간</option>
                                <option value={10}>10 구간</option>
                            </select>
                        </div>

                        <div className="setting-row">
                            <label>드론 기종:</label>
                            <select
                                value={settings.droneType}
                                onChange={e => setSettings(s => ({ ...s, droneType: e.target.value }))}
                            >
                                {DRONE_TYPES.map(type => (
                                    <option key={type} value={type}>{labelKo(type)}</option>
                                ))}
                            </select>
                        </div>

                        <button
                            className="analyze-btn"
                            onClick={analyzeRoute}
                            disabled={loading || !pointA || !pointB}
                        >
                            {loading ? '⏳ 분석 중...' : '🚀 경로 분석 시작'}
                        </button>
                    </div>

                    {/* 에러 */}
                    {error && (
                        <div className="error-message">❌ {error}</div>
                    )}

                    {/* 분석 결과 */}
                    {analysis && (
                        <>
                            {/* 종합 판정 */}
                            <div
                                className="overall-result"
                                style={{
                                    backgroundColor: getStatusColor(displayJudgment) + '20',
                                    borderColor: getStatusColor(displayJudgment)
                                }}
                            >
                                <h3>비행 경로 모의 분석</h3>
                                <div className="result-value" style={{ color: getStatusColor(displayJudgment) }}>
                                    {getStatusEmoji(displayJudgment)} {judgmentKo(displayJudgment)}
                                </div>
                                <div className="result-details">
                                    <span>📏 거리: {analysis.distance_m}m</span>
                                    <span>⏱️ 예상 비행 시간: {analysis.flight_time_min}분</span>
                                    {analysis.official_available && analysis.recommended_altitude != null &&
                                        <span>📍 권장 고도 {analysis.recommended_altitude}m</span>}
                                </div>
                                <div className="result-details">
                                    <span>🌤️ 기상 자료 출처: {formatSourceChain(analysis.weather_source_chain || analysis.weather_source)}</span>
                                    <span>🏙️ 건물 자료 출처: {formatSourceChain(analysis.building_source_chain || analysis.source_chain)}</span>
                                </div>
                                {displayJudgment === 'HOLD' && (
                                    <p className="alternative-notice">
                                        {reasonKo(analysis.reason || 'authoritative inputs unavailable')} · 실제 비행 판정에 사용할 수 없습니다.
                                    </p>
                                )}
                                {analysis.official_available && analysis.alternative_route && (
                                    <div className="alternative-notice">
                                        ⚠️ {analysis.alternative_route}
                                    </div>
                                )}
                            </div>

                            {/* 구간별 분석 */}
                            <div className="segments-panel">
                                <h3>📊 구간별 모의 분석</h3>
                                <div className="segments-grid">
                                    {analysis.segments.map(seg => (
                                        <div
                                            key={seg.id}
                                            className="segment-item"
                                            style={{ borderColor: getStatusColor(seg.status) }}
                                        >
                                            <div className="segment-header">
                                                <span>구간 {seg.id}</span>
                                                <span style={{ color: getStatusColor(seg.status) }}>
                                                    {getStatusEmoji(seg.status)} {judgmentKo(seg.status)}
                                                </span>
                                            </div>
                                            <div className="segment-info">
                                                <small>💨 풍속 {seg.wind_speed == null ? '미확인' : seg.wind_speed + ' m/s'}</small>
                                                <small>🏢 건물 높이 {seg.building_height == null ? '미확인' : seg.building_height + ' m (추정)'}</small>
                                                <small>🔎 건물 신뢰도 {seg.building_confidence ?? '미확인'}</small>
                                                <small>🛰️ 건물 자료: {labelKo(seg.building_source)}</small>
                                            </div>
                                            <div className="segment-info">
                                                <small>🌤️ 기상 자료 출처: {formatSourceChain(seg.weather_source_chain || seg.weather_source)}</small>
                                                <small>🏙️ 건물 자료 출처: {formatSourceChain(seg.building_source_chain || seg.building_source)}</small>
                                            </div>
                                            <div className="segment-reason">{reasonKo(seg.reason)}</div>
                                        </div>
                                    ))}
                                </div>
                            </div>

                            {/* 구간별 운용 상태 바 */}
                            <div className="corridor-bar">
                                <h3>🛤️ 구간별 모의 분석 결과</h3>
                                <div className="bar-container">
                                    {analysis.segments.map(seg => (
                                        <div
                                            key={seg.id}
                                            className="bar-segment"
                                            style={{
                                                backgroundColor: getStatusColor(seg.status),
                                                width: `${100 / analysis.segments.length}%`
                                            }}
                                            title={`구간 ${seg.id}: ${judgmentKo(seg.status)}`}
                                        />
                                    ))}
                                </div>
                                <div className="bar-labels">
                                    <span>출발점</span>
                                    <span>도착점</span>
                                </div>
                            </div>
                        </>
                    )}
                </section>
            </div>
        </div>
    )
}

export default CorridorSimulation
