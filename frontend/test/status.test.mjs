import test from 'node:test'
import assert from 'node:assert/strict'

import {
    getStatusColor,
    getStatusEmoji,
    getStatusLabel,
    getWorstStatus
} from '../src/status.js'

test('renders canonical API NO_GO as the red NO-GO display state', () => {
    assert.equal(getStatusLabel('NO_GO'), 'NO-GO')
    assert.equal(getStatusColor('NO_GO'), '#ef4444')
    assert.equal(getStatusEmoji('NO_GO'), '🔴')
    assert.equal(getWorstStatus(['GO', 'NO_GO', 'RESTRICT']), 'NO-GO')
})

test('a simulation cannot authorize segments or recommend altitude', async () => {
    const { projectCorridor } = await import('../src/status.js')
    const response = { official_available: false, overall_judgment: 'HOLD',
        recommended_altitude: 70, alternative_route: 'test', segments: [{ status: 'GO', reason: '안전 통과 가능' }] }
    const held = projectCorridor(response)
    assert.equal(held.segments[0].status, 'HOLD')
    assert.notEqual(held.segments[0].reason, response.segments[0].reason)
    assert.equal(held.recommended_altitude, null)
    assert.equal(held.alternative_route, null)
    assert.equal(response.segments[0].status, 'GO')
    const verified = { ...response, official_available: true, overall_judgment: 'NO_GO', segments: [{status: 'NO_GO'}] }
    assert.equal(projectCorridor(verified).segments[0].status, 'NO_GO')
    assert.equal(projectCorridor(verified).recommended_altitude, null)
})
