import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventStore } from '../src/domain/events.mjs'
import { FareBook } from '../src/domain/fares.mjs'
import { Ledger, REFUND_STATE } from '../src/domain/ledger.mjs'
import { MetroService } from '../src/application/metro-service.mjs'

function makeService() {
  const fareBook = new FareBook({
    tz: 'Asia/Shanghai',
    gateOwner: { M11: 'A', M14: 'A', R02: 'B', R06: 'B' },
    single: [
      { operator: 'A', effectiveFrom: '2026-12-01', fen: 350 },
      { operator: 'B', effectiveFrom: '2026-12-01', fen: 260 },
    ],
    linked: [{
      exit: 'M14', entrance: 'R02', maxMinutes: 18,
      effectiveFrom: '2026-12-01', fen: 510, shareFen: { A: 310, B: 200 },
    }],
  })
  return new MetroService({ fareBook, events: new EventStore(), ledger: new Ledger() })
}

const normalEvents = [
  { gate: 'A2', seq: 1, token: 'Q1', station: 'M11', direction: 'in', at: '2026-12-02T08:02:00+08:00' },
  { gate: 'A3', seq: 2, token: 'Q1', station: 'M14', direction: 'out', at: '2026-12-02T08:37:00+08:00' },
  { gate: 'B2', seq: 3, token: 'Q1', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' },
  { gate: 'B8', seq: 4, token: 'Q1', station: 'R06', direction: 'out', at: '2026-12-02T09:40:00+08:00' },
]

test('净退款不超过实际已收：外部部分扣费后退款按已收口径封顶', async () => {
  const service = makeService()
  await service.ingestGateBatch({ batchId: 'D1', events: normalEvents })
  // 外部只扣到 400（应收 610）
  await service.registerExternalCharge({
    paymentRef: 'Q1', externalRef: 'E1', fen: 400,
    occurredAt: '2026-12-02T09:41:00+08:00',
  })
  await service.lockBill('Q1', '2026-12-02')
  // 外部 400 跨行摊配：A 行封顶 350，余额 50 顺延 B 行；内部只补 610-400=210
  const locked = service.ledger.currentBill('Q1', '2026-12-02')
  const externalByLine = Object.fromEntries(locked.lines.map(l => [l.stations, l.externalFen]))
  assert.equal(externalByLine['M11->M14'], 350)
  assert.equal(externalByLine['R02->R06'], 50)
  assert.equal(
    service.ledger.listCharges('Q1').reduce((a, v) => a + v.fen, 0), 210)

  await service.addClockAdjustment({ id: 'C1', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: -2580 })
  const refunds = service.ledger.listRefunds('Q1')
  // 期望退 100，已收 610（400 外部 + 210 内部）足够覆盖
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0].fen, 100)
})

test('退款到账后再次重算不会产生重复退款', async () => {
  const service = makeService()
  const { InMemoryChannel } = await import('../src/infrastructure/channel.mjs')
  const channel = new InMemoryChannel()
  await service.ingestGateBatch({ batchId: 'D1', events: normalEvents })
  await service.lockBill('Q1', '2026-12-02')
  await service.addClockAdjustment({ id: 'C1', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: -2580 })
  await service.dispatchDueRefunds('Q1', '2026-12-02', channel)
  const [claim] = service.ledger.listRefunds('Q1')
  channel.queueRefundStatus(claim.channelRef, [{ state: 'paid', fen: 100 }])
  await service.syncRefund(claim.claimId, channel)
  assert.equal(claim.state, REFUND_STATE.PAID)

  // 无金额变化的再次重算
  await service.addClockAdjustment({ id: 'C2', gate: 'A2', firstSeq: 1, lastSeq: 1, offsetSec: 0 })
  const refunds = service.ledger.listRefunds('Q1')
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0].state, REFUND_STATE.PAID)
  assert.equal(service.passengerView('Q1', '2026-12-02').refundedFen, 100)
})

test('乘客视图明确展示暂结原因、已退金额与在途未到账', async () => {
  const service = makeService()
  const { InMemoryChannel } = await import('../src/infrastructure/channel.mjs')
  const channel = new InMemoryChannel()
  await service.ingestGateBatch({ batchId: 'D1', events: normalEvents })
  await service.lockBill('Q1', '2026-12-02')
  await service.addClockAdjustment({ id: 'C1', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: -2580 })
  await service.dispatchDueRefunds('Q1', '2026-12-02', channel)

  const view = service.passengerView('Q1', '2026-12-02')
  assert.equal(view.refundInFlightFen, 100)
  assert.equal(view.refundedFen, 0)
  // 账单行带可解释原因
  assert.ok(view.lines.every(line => line.reason && line.reason.length > 0))
})

test('费率册拒绝分成之和不等于联程价的配置', () => {
  assert.throws(() => new FareBook({
    single: [],
    linked: [{
      exit: 'X', entrance: 'Y', maxMinutes: 10, effectiveFrom: '2026-12-01',
      fen: 510, shareFen: { A: 300, B: 200 },
    }],
  }), error => error.code === 'FARE_SHARE_MISMATCH')
})
