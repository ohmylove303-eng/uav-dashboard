const judgments = new Map([
    ['GO', '운용 가능'], ['RESTRICT', '운용 제한'], ['HOLD', '판단 보류'],
    ['NO_GO', '운용 불가'], ['NO-GO', '운용 불가']
])

export function judgmentKo(value) {
    return judgments.get(value) ?? '판정 미확인'
}

const labels = new Map(Object.entries({
    Gate0: '비행 제한 조건', Gate1: '위성 수신', Gate2: '가시거리', Gate3: '지속풍', Gate4: '돌풍',
    Authority: '공식 자료 확인', building: '건물', weather: '기상', canyon_width: '건물 사이 거리',
    surface_only: '지상 자료만 사용', browser_synthetic: '브라우저 모의 자료',
    browser_fallback: '브라우저 임시 자료', client_fallback: '기기 임시 자료', surface_fallback: '대체 지상 자료',
    manual_surface_input: '직접 입력한 지상 자료', open_meteo_surface: '오픈메테오 지상 자료',
    kma_surface_observation: '기상청 지상 관측', kma_radiosonde: '기상청 고층 기상 관측',
    kma_wind_profiler: '기상청 고도별 바람 관측', kma_radiosonde_wind_profiler: '기상청 고층 기상 및 바람 관측',
    vworld_wfs: '브이월드 공간정보', vworld: '브이월드', official_gis_bridge: '공식 공간정보 중계 서버',
    building_profile: '건물 특성 자료', building_height_heuristic: '건물 높이 추정값',
    building_height_fallback: '건물 높이 대체값', coordinate_based: '좌표 기반 추정',
    official_verified: '공식 자료 확인', official_floor_count_derived: '공식 층수로 추정한 높이',
    official_floor_count: '공식 층수', official_building_height: '공식 건물 높이', molit_registry: '국토교통부 건축물대장',
    molit_building_hub: '국토교통부 건축허브', unavailable: '자료 없음', unverified: '미확인',
    official_unavailable: '공식 자료 없음', official_building_unavailable: '공식 건물 자료 없음',
    building_unavailable: '건물 자료 없음', official_building_height_unavailable: '공식 건물 높이 미확인',
    official_registry_height_missing: '건축물대장에 높이 없음', official_canyon_width_unavailable: '공식 거리 자료 없음',
    canyon_selection_id_missing: '선택 지점 정보 없음', canyon_target_identifier_missing: '대상 건물 정보 없음',
    selection_snapshot_mismatch: '선택한 지점과 조회 자료 불일치', canyon_selection_mismatch: '선택 지점 불일치',
    canyon_target_identifier_mismatch: '대상 건물 불일치', missing_vworld_data_api_key: '브이월드 자료 인증키 미설정',
    official_gis_bridge_timeout: '공간정보 중계 응답 시간 초과', official_gis_bridge_unavailable: '공간정보 중계 연결 불가',
    surface_weather_auth_denied: '지상 기상자료 인증 거부', surface_weather_unconfigured: '지상 기상자료 인증 미설정',
    surface_weather_timeout: '지상 관측 응답 시간 초과', surface_weather_upstream_unavailable: '지상 관측자료 수신 불가',
    weather_unavailable: '기상자료 없음', upper_air_profile_unavailable: '고층 관측자료 없음',
    wind_profiler_unavailable: '고도별 바람 관측자료 없음', non_authoritative_weather: '공식 기상자료 미확인',
    'authoritative inputs unavailable': '공식 입력 자료 미확인', 'Custom (Generic)': '사용자 지정 기종'
}))

export function labelKo(value) {
    if (!value) return '미확인'
    return String(value).split(' + ').map(part => labels.get(part) ?? part).join(' · ')
}

export function reasonKo(value) {
    if (!value) return '사유 미확인'
    return String(value).split(' / ').map(part => {
        const match = part.match(/^(building|canyon_width|weather):(.+)$/)
        if (match) {
            const detail = labels.get(match[2]) ?? '공식 자료 확인 필요'
            return labelKo(match[1]) + ' · ' + detail
        }
        return labelKo(part).replaceAll('GPS:', '미국 위성 ').replaceAll('GLO:', '러시아 위성 ').replaceAll(' vs ', ' / ')
    }).join(' / ')
}
