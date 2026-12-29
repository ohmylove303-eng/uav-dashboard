import { useState, useEffect, useRef } from 'react'
import { forward as toMgrs } from 'mgrs'
import MapView from './components/MapView'
import CorridorSimulation from './components/CorridorSimulation'
import {
    fetchJson,
    getDefaultApiBaseUrl,
    getInitialApiBaseUrl,
    normalizeApiBaseUrl,
    saveApiBaseUrl
} from './api'
import { getStatusColor, getStatusEmoji } from './status'
import { judgmentKo, labelKo, reasonKo } from './korean'
import {
    selectionAt, selectionQuery, evaluationBody, matchesEvaluation,
    selectedSite, displayWeather, formatNumber, stationWindRows, stationProfileNotes
} from './selection'
import './App.css'

const TABS = [
    { id: 'flight', label: '🚦 비행 판정', description: '항목별 운용 조건 확인' },
    { id: 'corridor', label: '🛤️ 비행 경로 모의 분석', description: '경로 위험도 분석', isNew: true }
]

const DRONE_SPECS = {
    'DJI Mini 3 Pro': { wind: 10.7, gust: 13.0, desc: '소형' },
    'DJI Mavic 3': { wind: 12.0, gust: 15.0, desc: '준전문가용' },
    'DJI Matrice 300 RTK': { wind: 15.0, gust: 18.0, desc: '산업용' },
    'DJI Inspire 3': { wind: 14.0, gust: 16.0, desc: '전문 촬영용' },
    'Custom (Generic)': { wind: 10.0, gust: 12.0, desc: '일반 기준' }
}

const DRONE_MODELS = Object.keys(DRONE_SPECS)

function gridReference({ lat, lon }) {
    if (lat < -80 || lat > 84 || Math.abs(lon) > 180) return '범위 밖'
    return toMgrs([lon, lat], 5)
}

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

function WeatherPanel({ weather }) {
    const reference = weather?.reference === true
    const gust = weather?.gust_observation
    const publicGust = reference && gust?.source === 'kma_aws_public_wss' && gust.status === 'reference_only'
    const source = reference ? (weather.minute ? '기상청 매분 관측 · 참고용'
        : weather.asos ? '기상청 ASOS 시간 관측 · 참고용' : '기상청 지상 관측 · 참고용')
        : weather?.source_chain?.length ? formatSourceChain(weather.source_chain) : weather?.source ? labelKo(weather.source) : null
    const readings = [
        ['풍속', weather?.wind_speed, ' m/s', 1],
        ['풍향', weather?.wind_direction, '°', 0],
        ['가시거리', weather?.visibility, ' km', 1],
        ['기온', weather?.temperature, '°C', 1],
        ['돌풍', weather?.gust_speed, ' m/s', 1],
        ['강수 확률', weather?.precipitation_prob, '%', 0],
    ]
    return (
        <div className="weather-panel" aria-live="polite">
            <div className="panel-heading">
                <h3>🌤️ 기상 정보</h3>
                {source && <span>{source}</span>}
            </div>
            {!weather ? <p className="empty-state">기상 정보를 불러오는 중입니다.</p>
                : weather.unavailable ? <p className="empty-state">{reasonKo(weather.reason)} · 현재 표시할 관측값이 없습니다.</p>
                : <>
                    {reference && <p className="observation-note">
                        {weather.station} 관측소 · 선택 지점에서 {formatNumber(weather.distance, 2)} km · {' '}
                        <time dateTime={weather.observed}>{new Date(weather.observed).toLocaleString('ko-KR', {
                            timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
                        })} (한국 시각)</time>
                    </p>}
                    {(publicGust || gust?.status === 'verified') && Number.isFinite(Date.parse(gust.peak_utc)) && <p data-gust-source="">
                        {weather.station_name || weather.station} 관측소 · {publicGust ? '날씨누리 ' : ''}AWS 최대순간풍속{reference ? ' (참고용)' : ''} · {gust.sample_count}/60분 확인 · {' '}
                        {new Date(gust.peak_utc).toLocaleTimeString('ko-KR', {
                            timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit'
                        })} (한국시간)
                    </p>}
                    <div className="weather-grid">
                        {readings.map(([label, value, unit, digits]) => (
                            <div key={label} className="weather-item">
                                <span className="label">{label}</span>
                                <span className="value">{label === '풍향' && weather.direction_label
                                    ? weather.direction_label : Number.isFinite(value) ? formatNumber(value, digits) + unit : '—'}</span>
                            </div>
                        ))}
                    </div>
                    <div className="source-details">
                        {reference ? <p className="observation-warning">
                            {weather.gaps ? `판정에 필요한 ${weather.gaps} 관측값이 없습니다.` : reasonKo(weather.reason) + '.'}
                            {' '}인근 관측소의 참고 자료이며 비행 판정에 사용하지 않습니다.
                        </p> : <>
                            <p><strong>자료 출처</strong> {formatSourceChain(weather.source_chain)}</p>
                            <p><strong>고도별 기상자료</strong> {labelKo(weather.profile_source)}</p>
                            <p><strong>지자기 지수</strong> {formatNumber(weather.kp_index)}</p>
                        </>}
                    </div>
                </>}
        </div>
    )
}

function App() {
    const [activeTab, setActiveTab] = useState('flight')
    const [showBanner, setShowBanner] = useState(true)
    const [apiBaseUrl, setApiBaseUrl] = useState(getInitialApiBaseUrl)
    const [apiBaseDraft, setApiBaseDraft] = useState(apiBaseUrl)
    const [apiHealth, setApiHealth] = useState({
        status: 'checking',
        message: '서버 연결 확인 중'
    })

    const [location, setLocation] = useState(() => selectionAt(37.5662952, 126.9779451))
    const pendingEvaluation = useRef(null)
    const [weather, setWeather] = useState(null)
    const [evaluation, setEvaluation] = useState(null)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState(null)
    const [buildingInfo, setBuildingInfo] = useState(null)
    const [buildingLoading, setBuildingLoading] = useState(false)

    const [formData, setFormData] = useState({
        wind_alignment: '직각',
        mission_altitude: 30,
        no_fly_zone: false,
        crowd_area: false,
        gps_locked: 12,
        glonass_locked: 6,
        drone_model: 'DJI Mavic 3'
    })

    const setNumberField = (field, value) => {
        setFormData(prev => ({
            ...prev,
            [field]: value === '' ? '' : Number(value)
        }))
    }

    const handleLocationSelect = (lat, lon) => {
        setLocation(selectionAt(lat, lon))
    }

    useEffect(() => {
        let active = true
        let refresh
        const controller = new AbortController()
        const options = { signal: controller.signal }
        const params = selectionQuery(location)
        setWeather(null)
        setBuildingInfo(null)
        setBuildingLoading(true)
        setApiHealth({ status: 'checking', message: '서버 연결 확인 중' })

        const loadWeather = async () => {
            try {
                const data = await fetchJson(apiBaseUrl, '/api/weather?' + params + '&include_reference=true', options)
                if (!active) return
                const shown = displayWeather(data, location)
                if (!shown) throw new Error('selection_mismatch')
                setWeather(shown)
                setApiHealth({ status: 'online', message: '서버 응답 확인' })
                if (shown.reference) {
                    const remaining = Date.parse(shown.observed) + shown.maxAge - Date.now()
                    refresh = setTimeout(() => {
                        setWeather(null)
                        loadWeather()
                    }, Math.max(0, Math.min(remaining, shown.gust_observation ? 60000 : shown.minute ? 180000 : 3600000)))
                } else {
                    refresh = setTimeout(loadWeather, shown.unavailable ? 60000 : 5 * 60000)
                }
            } catch {
                if (!active) return
                setWeather({ unavailable: true, reason: 'weather_unavailable' })
                setApiHealth({ status: 'offline', message: '기상자료 수신 실패' })
                refresh = setTimeout(loadWeather, 60000)
            }
        }
        loadWeather()
        fetchJson(apiBaseUrl, '/api/building-height?' + params, options)
            .then(data => {
                if (active && data?.selection_id === location.selection_id) setBuildingInfo(data)
            })
            .catch(() => {
                if (active) setBuildingInfo({ reason: 'official_building_unavailable' })
            })
            .finally(() => { if (active) setBuildingLoading(false) })
        return () => {
            active = false
            clearTimeout(refresh)
            controller.abort()
        }
    }, [apiBaseUrl, location])

    useEffect(() => {
        setLoading(false)
        setEvaluation(null)
        setError(null)
        return () => pendingEvaluation.current?.abort()
    }, [apiBaseUrl, location, formData])

    const performEvaluation = async () => {
        pendingEvaluation.current?.abort()
        const controller = new AbortController()
        pendingEvaluation.current = controller
        setLoading(true)
        setError(null)
        setEvaluation(null)
        try {
            const data = await fetchJson(apiBaseUrl, '/api/evaluate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: controller.signal,
                body: JSON.stringify(evaluationBody(location, formData))
            })
            if (controller.signal.aborted) return
            if (!matchesEvaluation(data, location)) {
                setError('판단 보류 · 선택 지점과 판정 자료의 일치 여부를 확인할 수 없습니다.')
                return
            }
            setEvaluation(data)
            setApiHealth({ status: 'online', message: '판정 서버 응답 확인' })
        } catch {
            if (controller.signal.aborted) return
            setError('판단 보류 · 서버에서 판정 결과를 받지 못했습니다. 입력값과 서버 연결을 확인해 주세요.')
        } finally {
            if (!controller.signal.aborted) setLoading(false)
        }
    }

    const handleApiSubmit = (event) => {
        event.preventDefault()
        const normalized = saveApiBaseUrl(apiBaseDraft)
        setApiBaseUrl(normalized)
        setApiBaseDraft(normalized)
        setEvaluation(null)
        setError(null)
    }

    const handleApiReset = () => {
        saveApiBaseUrl('')
        const defaultBase = getDefaultApiBaseUrl()
        setApiBaseUrl(defaultBase)
        setApiBaseDraft(defaultBase)
        setEvaluation(null)
        setError(null)
    }

    const apiLabel = {
        checking: '확인 중',
        online: '연결됨',
        offline: '연결 끊김'
    }[apiHealth.status]

    const apiBaseDisplay = normalizeApiBaseUrl(apiBaseUrl) || '기본 서버'
    const site = selectedSite(location, buildingInfo, evaluation)
    const height = site?.height_m
    const buildingReason = evaluation ? evaluation.building_selection?.reason : buildingInfo?.reason
    const gap = evaluation?.canyon_evidence?.official_available ? evaluation.canyon_evidence.facade_gap_m : null
    const layerWindItems = stationWindRows(evaluation)
    const droneJudgments = evaluation ? [[formData.drone_model, evaluation.final_judgment]] : []
    const displayJudgment = evaluation?.final_judgment
    const selectedSpec = evaluation?.drone_spec || DRONE_SPECS[formData.drone_model]
    const urbanFactors = evaluation?.urban_factors || {}
    const evaluationHwRatio = height > 0 && gap > 0 ? urbanFactors.H_W_ratio : null

    return (
        <div className="app">
            <header className="header">
                <h1>🚁 도시지역 드론 운용 판단체계</h1>
                <p>건물 사이의 바람과 고도별 기상 정보를 함께 확인합니다.</p>
            </header>

            {showBanner && (
                <div className="feature-banner">
                    <span className="banner-icon">🛤️</span>
                    <span className="banner-text">
                        <strong>신규</strong> 비행 경로 모의 분석에서 출발점부터 도착점까지의 경로와 구간 위험도를 함께 확인할 수 있습니다.
                    </span>
                    <button
                        className="banner-close"
                        onClick={() => setShowBanner(false)}
                        aria-label="배너 닫기"
                    >
                        ×
                    </button>
                </div>
            )}

            <nav className="tab-navigation">
                {TABS.map(tab => (
                    <button
                        key={tab.id}
                        className={`tab-btn ${activeTab === tab.id ? 'active' : ''}`}
                        onClick={() => setActiveTab(tab.id)}
                    >
                        <span className="tab-label">{tab.label}</span>
                        {tab.isNew && <span className="tab-new-badge">신규</span>}
                        <span className="tab-desc">{tab.description}</span>
                    </button>
                ))}
            </nav>

            <section className={`api-status-bar ${apiHealth.status}`} aria-live="polite">
                <div className="api-status-main">
                    <span className="api-status-dot" />
                    <div>
                        <strong>서버 {apiLabel}</strong>
                        <span>{apiHealth.message} · {apiBaseDisplay}</span>
                    </div>
                </div>
                <form className="api-url-form" onSubmit={handleApiSubmit}>
                    <input
                        value={apiBaseDraft}
                        onChange={event => setApiBaseDraft(event.target.value)}
                        placeholder="서버 주소"
                        aria-label="기본 서버 주소"
                    />
                    <button type="submit">저장</button>
                    <button type="button" onClick={handleApiReset}>초기화</button>
                </form>
            </section>

            {activeTab === 'flight' && (
                <main className="main">
                    <section className="left-panel">
                        <div className="map-container">
                            <div className="map-wrapper">
                                <MapView
                                    lat={location.lat}
                                    lon={location.lon}
                                    onLocationSelect={handleLocationSelect}
                                    footprint={site?.ring}
                                />
                            </div>

                            <div className="map-info">
                                <span>📍 {location.lat.toFixed(6)}, {location.lon.toFixed(6)}</span>
                                <span>MGRS {gridReference(location)}</span>
                                <span className="building-badge">
                                    {buildingLoading && !evaluation ? '건축물대장 조회 중…' : site
                                        ? (site.building_name || '건축물대장 확인') + (site.floor_count ? ' · ' + site.floor_count + '층' : '')
                                        : reasonKo(buildingReason || 'official_building_unavailable')}
                                </span>
                            </div>
                        </div>

                        <div className="input-form">
                            <h3>🏙️ 현장 정보</h3>
                            <div className="form-row">
                                <label>
                                    공식 건물 높이
                                    <strong>{height > 0 ? formatNumber(height) + ' m' : '미확인'}</strong>
                                </label>
                                <label>
                                    맞은편 건물까지의 간격
                                    <strong>{gap > 0 ? formatNumber(gap, 2) + ' m' : evaluation ? '미확인' : '판정 시 조회'}</strong>
                                </label>
                            </div>
                            {gap > 0 && evaluation.canyon_evidence.selection_id === location.selection_id
                                && typeof evaluation.canyon_evidence.receipt?.snapshot?.snapshot_at === 'string' && <p data-gis-source="">
                                브이월드 저장 형상 · {evaluation.canyon_evidence.receipt.snapshot.snapshot_at.slice(0, 10)}
                                {' · 도로 폭 '}{formatNumber(evaluation.canyon_evidence.official_road_right_of_way_width_m, 1)} m
                            </p>}
                            {site && <div className="form-row">
                                <label>용적률<strong>{site.far_percent == null ? '미확인' : formatNumber(site.far_percent, 2) + '%'}</strong></label>
                                <label>건폐율<strong>{site.bcr_percent == null ? '미확인' : formatNumber(site.bcr_percent, 2) + '%'}</strong></label>
                            </div>}
                            <div className="form-row">
                                <label>
                                    건물 높이와 간격의 비율
                                    <strong>{formatNumber(evaluationHwRatio, 2)}</strong>
                                </label>
                                <label>
                                    골목과 바람의 방향
                                    <select
                                        value={formData.wind_alignment}
                                        onChange={event => setFormData(prev => ({ ...prev, wind_alignment: event.target.value }))}
                                    >
                                        <option value="일치">일치 (풍향=골목)</option>
                                        <option value="직각">직각</option>
                                        <option value="불명">불명</option>
                                    </select>
                                </label>
                            </div>

                            <div className="form-row">
                                <label>
                                    임무 고도
                                    <div className="input-with-hint">
                                        <input
                                            type="number"
                                            min="5"
                                            value={formData.mission_altitude}
                                            onChange={event => setNumberField('mission_altitude', event.target.value)}
                                        />
                                        <span>m</span>
                                    </div>
                                </label>
                                <label>
                                    드론 기종
                                    <select
                                        value={formData.drone_model}
                                        onChange={event => setFormData(prev => ({ ...prev, drone_model: event.target.value }))}
                                    >
                                        {DRONE_MODELS.map(model => (
                                            <option key={model} value={model}>{labelKo(model)}</option>
                                        ))}
                                    </select>
                                </label>
                            </div>

                            <div className="form-row">
                                <label>
                                    미국 항법위성 수
                                    <div className="input-with-hint">
                                        <input
                                            type="number"
                                            min="0"
                                            value={formData.gps_locked}
                                            onChange={event => setNumberField('gps_locked', event.target.value)}
                                        />
                                        <span>개</span>
                                    </div>
                                </label>
                                <label>
                                    러시아 항법위성 수
                                    <div className="input-with-hint">
                                        <input
                                            type="number"
                                            min="0"
                                            value={formData.glonass_locked}
                                            onChange={event => setNumberField('glonass_locked', event.target.value)}
                                        />
                                        <span>개</span>
                                    </div>
                                </label>
                            </div>

                            <h3>🚫 필수 중단 조건 확인</h3>
                            <div className="form-row checkboxes">
                                <label className="checkbox-label">
                                    <input
                                        type="checkbox"
                                        checked={formData.no_fly_zone}
                                        onChange={event => setFormData(prev => ({ ...prev, no_fly_zone: event.target.checked }))}
                                    />
                                    비행금지구역
                                </label>
                                <label className="checkbox-label">
                                    <input
                                        type="checkbox"
                                        checked={formData.crowd_area}
                                        onChange={event => setFormData(prev => ({ ...prev, crowd_area: event.target.checked }))}
                                    />
                                    인파밀집지역
                                </label>
                            </div>

                            <button
                                onClick={performEvaluation}
                                className="btn btn-primary"
                                disabled={loading}
                            >
                                {loading ? '판정 중...' : '비행 가능 여부 판정'}
                            </button>
                        </div>
                    </section>

                    <section className="right-panel">
                        <WeatherPanel weather={weather} />

                        {evaluation && (
                            <>
                                <div className="gates-panel">
                                    <h3>🚦 항목별 판정 결과</h3>
                                    <div className="gates-grid">
                                        {(evaluation.gates || []).map((gate, idx) => (
                                            <div
                                                key={`${gate.gate}-${idx}`}
                                                className="gate-item"
                                                style={{ borderColor: getStatusColor(gate.status) }}
                                            >
                                                <div className="gate-header">
                                                    <span className="gate-name">{labelKo(gate.gate)}</span>
                                                    <span className="gate-emoji">{getStatusEmoji(gate.status)}</span>
                                                </div>
                                                <div
                                                    className="gate-status"
                                                    style={{ color: getStatusColor(gate.status) }}
                                                >
                                                    {judgmentKo(gate.status)}
                                                </div>
                                                <div className="gate-reason">{reasonKo(gate.reason)}</div>
                                            </div>
                                        ))}
                                    </div>
                                </div>

                                <div className="ews-panel">
                                    <h3>📊 도시 환경 보정 결과</h3>
                                    <div className="ews-info">
                                        <p><strong>보정 풍속:</strong> {formatNumber(evaluation.ews)} m/s</p>
                                        <p><strong>건물 사이 바람 보정계수:</strong> {formatNumber(urbanFactors.Fcanyon, 2)}</p>
                                        <p><strong>가중치 적용 전 계수:</strong> {formatNumber(urbanFactors.Fcanyon_raw, 2)}</p>
                                        <p><strong>건물 가중치:</strong> {formatNumber(urbanFactors.building_canyon_weight, 3)}</p>
                                        <p><strong>건물 높이와 건물 간격의 비율:</strong> {formatNumber(evaluationHwRatio, 2)}</p>
                                        <p><strong>고도별 기상자료:</strong> {layerWindItems.length ? labelKo(evaluation.profile_source) : '미확인'}</p>
                                        <p><strong>건물 자료:</strong> {labelKo(evaluation.building_source || urbanFactors.building_source)}</p>
                                        <p><strong>기상 자료 출처:</strong> {formatSourceChain(evaluation.weather_source_chain || evaluation.weather?.source_chain)}</p>
                                        <p><strong>건물 자료 출처:</strong> {formatSourceChain(evaluation.building_source_chain || urbanFactors.building_source_chain)}</p>
                                        <p><strong>건물 신뢰도:</strong> {evaluation.building_evidence?.official_available ? formatNumber(evaluation.building_confidence, 2) : '미확인'}</p>
                                    </div>
                                </div>

                                <div className="drone-panel">
                                    <h3>🚁 기종 판정</h3>
                                    <div className="drone-grid">
                                        {droneJudgments.map(([type, status]) => (
                                            <div
                                                key={type}
                                                className="drone-item"
                                                style={{
                                                    backgroundColor: `${getStatusColor(status)}22`,
                                                    borderColor: getStatusColor(status)
                                                }}
                                            >
                                                <div className="drone-type">{labelKo(type)}</div>
                                                <div className="drone-status" style={{ color: getStatusColor(status) }}>
                                                    {getStatusEmoji(status)} {judgmentKo(status)}
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                    {selectedSpec && (
                                        <div className="spec-strip">
                                            <span>{selectedSpec.desc}</span>
                                            <span>지속풍 {formatNumber(selectedSpec.wind)} m/s</span>
                                            <span>돌풍 {formatNumber(selectedSpec.gust)} m/s</span>
                                        </div>
                                    )}
                                </div>

                                <div className="layer-wind-panel">
                                    <h3>관측소 높이별 풍속 · 참고용</h3>
                                    {stationProfileNotes(evaluation).map(note => <p key={note}>{note}</p>)}
                                    <p>높이는 각 관측소 기준입니다. 선택 지점의 비행 판정에는 쓰지 않습니다.</p>
                                    {layerWindItems.length ? <>
                                        <div className="layer-wind-grid">
                                            {layerWindItems.map((layer, idx) => (
                                                <div key={idx} className="layer-item">
                                                    <span className="layer-alt">{layer.height_field} {layer.height_m} m</span>
                                                    <span className="layer-speed">{formatNumber(layer.wind_speed_mps)} m/s · {formatNumber(layer.wind_direction_deg, 0)}°</span>
                                                    <span className="layer-density">{layer.caption}</span>
                                                </div>
                                            ))}
                                        </div>
                                    </> : (
                                        <p className="empty-state">0~200m 구간의 관측소 풍속 자료가 없습니다.</p>
                                    )}
                                </div>

                                <div
                                    className="final-judgment"
                                    style={{
                                        backgroundColor: `${getStatusColor(displayJudgment)}24`,
                                        borderColor: getStatusColor(displayJudgment)
                                    }}
                                >
                                    <h2>최종 판정</h2>
                                    <div
                                        className="judgment-result"
                                        style={{ color: getStatusColor(displayJudgment) }}
                                    >
                                        {getStatusEmoji(displayJudgment)} {judgmentKo(displayJudgment)}
                                    </div>
                                </div>
                            </>
                        )}

                        {error && (
                            <div className="error-panel" role="alert">
                                {error}
                            </div>
                        )}
                    </section>
                </main>
            )}

            {activeTab === 'corridor' && (
                <CorridorSimulation key={apiBaseUrl} apiBaseUrl={apiBaseUrl} />
            )}

            <footer className="footer">
                <p>자료 제공처 안내 · 미국 우주기상예측센터 | 오픈메테오 | 기상청 | 브이월드</p>
                <p>실제 비행 전 드론원스톱에서 비행금지구역 확인 필수</p>
            </footer>
        </div>
    )
}

export default App
