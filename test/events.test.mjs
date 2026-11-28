import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventStore } from '../src/domain/events.mjs'
import { accreditedAtMs } from '../src/domain/clock.mjs'

test('带 batchId 的校时只修正同批次流水，不跨批次作用', () => {
  const store = new EventStore()
  const b1 = store.ingestBatch({
    batchId: 'B1',
    events: [{ gate: 'G1', seq: 7, token: 'T', station: 'M11', direction: 'in', at: '2026-12-02T08:00:00+08:00' }],
  }).accepted[0]
  const b2 = store.ingestBatch({
    batchId: 'B2',
    events: [{ gate: 'G2', seq: 7, token: 'T', station: 'M11', direction: 'in', at: '2026-12-02T08:00:00+08:00' }],
  }).accepted[0]

  // 批次级校时：只对 B2 批次的 G2 生效
  store.addCorrection({ id: 'CB', gate: 'G2', firstSeq: 1, lastSeq: 10, offsetSec: 600, batchId: 'B2' })
  const corrections = store.correctionsFor(b2.gate, b2.seq, b2.batchId)
  assert.equal(corrections.length, 1)
  assert.equal(accreditedAtMs(b2, corrections), Date.parse('2026-12-02T08:10:00+08:00'))

  // B1 批次流水即使序号落在区间内也不受影响（设备+批次双重约束）
  const foreignCorrections = store.correctionsFor(b1.gate, b1.seq, b1.batchId)
  assert.equal(foreignCorrections.length, 0)

  // 不带 batchId 的校时是全局设备级，但仍只能作用本设备序号区间
  store.addCorrection({ id: 'CG', gate: 'G1', firstSeq: 1, lastSeq: 10, offsetSec: 300 })
  const globalView = store.correctionsFor(b1.gate, b1.seq, b1.batchId)
  assert.equal(globalView.length, 1)
  assert.equal(accreditedAtMs(b1, globalView), Date.parse('2026-12-02T08:05:00+08:00'))
})

test('确认流水只打标记，原始报文与原始时间不变且可回查', () => {
  const store = new EventStore()
  store.ingestBatch({
    batchId: 'B1',
    events: [{ gate: 'G1', seq: 1, token: 'T', station: 'M11', direction: 'in', at: '2026-12-02T08:00:00+08:00' }],
  })
  const confirmed = store.confirmFlow('G1', 1)
  assert.equal(confirmed.confirmed, true)
  assert.equal(confirmed.rawAt, '2026-12-02T08:00:00+08:00')
  // 幂等
  const again = store.confirmFlow('G1', 1)
  assert.equal(again.recordId, confirmed.recordId)
  const byId = store.confirmByRecordId(confirmed.recordId)
  assert.equal(byId.confirmed, true)
})

test('非法批次与流水被拒绝并给出原因，不污染有效流水', () => {
  const store = new EventStore()
  const result = store.ingestBatch({
    batchId: 'B1',
    events: [
      { gate: 'G1', seq: 1, token: 'T', station: 'M11', direction: 'in', at: '2026-12-02T08:00:00+08:00' },
      { gate: 'G2', seq: 'x', token: 'T', station: 'M14', direction: 'out', at: '2026-12-02T08:30:00+08:00' },
      { gate: 'G3', seq: 3, station: 'M14', direction: 'out', at: '2026-12-02T08:30:00+08:00' },
    ],
  })
  assert.equal(result.accepted.length, 1)
  assert.equal(result.rejected.length, 2)
  assert.ok(result.rejected[0].reason.includes('seq'))
  assert.ok(result.rejected[1].reason.includes('token'))
  assert.equal(store.listFlows().length, 1)

  assert.throws(() => store.ingestBatch({ batchId: 'B2', events: [] }), /没有流水/)
  assert.throws(() => store.ingestBatch({ events: [] }), /batchId/)
})
