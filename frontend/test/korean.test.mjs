import test from 'node:test'
import assert from 'node:assert/strict'
import { judgmentKo, labelKo, reasonKo } from '../src/korean.js'
import { getStatusLabel, getStatusColor } from '../src/status.js'

test('화면 문구와 서버 상태값을 분리한다', () => {
    assert.equal(judgmentKo('GO'), '운용 가능')
    assert.equal(judgmentKo('RESTRICT'), '운용 제한')
    assert.equal(judgmentKo('HOLD'), '판단 보류')
    assert.equal(judgmentKo('NO_GO'), '운용 불가')
    assert.equal(judgmentKo('NO-GO'), '운용 불가')
    assert.equal(judgmentKo(undefined), '판정 미확인')
    assert.equal(getStatusLabel('NO_GO'), 'NO-GO')
    assert.equal(getStatusColor('NO_GO'), '#ef4444')
})
test('인증 거부와 설정 누락을 구분한다', () => {
    assert.equal(reasonKo('weather:surface_weather_auth_denied'), '기상 · 지상 기상자료 인증 거부')
    assert.equal(reasonKo('weather:surface_weather_unconfigured'), '기상 · 지상 기상자료 인증 미설정')
    assert.equal(reasonKo('building:unavailable / canyon_width:canyon_selection_id_missing'), '건물 · 자료 없음 / 건물 사이 거리 · 선택 지점 정보 없음')
    assert.equal(labelKo('kma_surface_observation + kma_radiosonde'), '기상청 지상 관측 · 기상청 고층 기상 관측')
    assert.equal(labelKo('DJI Mini 3 Pro'), 'DJI Mini 3 Pro')
})
