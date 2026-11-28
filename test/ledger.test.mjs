import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventStore } from '../src/domain/events.mjs'
import { FareBook } from '../src/domain/fares.mjs'
import { Ledger, BILL_STATE, REFUND_STATE, LINE_KIND } from '../src/domain/ledger.mjs'
import { recognize } from '../src/domain/recognition.mjs'
import { InMemoryChannel } from '../src/infrastructure/channel.mjs'
import { MetroService } from '../src/application/metro-service.mjs'

const DATE = '2026-12-02'

function makeFareBook() {
  return new FareBook({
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
}

function makeService() {
  return new MetroService({ fareBook: makeFareBook(), events: new EventStore(), ledger: new Ledger() })
}

const linkedEvents = [
  { gate: 'A2', seq: 1, token: 'P1', station: 'M11', direction: 'in', at: '2026-12-02T08:02:00+08:00' },
  { gate: 'A3', seq: 2, token: 'P1', station: 'M14', direction: 'out', at: '2026-12-02T08:37:00+08:00' },
  { gate: 'B2', seq: 3, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T08:47:00+08:00' },
  { gate: 'B8', seq: 4, token: 'P1', station: 'R06', direction: 'out', at: '2026-12-02T08:55:00+08:00' },
]

// 与 fixtures/gates.json 同形：原始 25 分钟间隔，需 +900 秒校时才落入窗口
const fixtureStyleEvents = [
  { gate: 'A2', seq: 1, token: 'P1', station: 'M11', direction: 'in', at: '2026-12-02T08:02:00+08:00' },
  { gate: 'A3', seq: 2, token: 'P1', station: 'M14', direction: 'out', at: '2026-12-02T08:37:00+08:00' },
  { gate: 'B2', seq: 3, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T09:02:00+08:00' },
  { gate: 'B8', seq: 4, token: 'P1', station: 'R06', direction: 'out', at: '2026-12-02T09:10:00+08:00' },
]

test('暂结账单可重算，锁账前不产生任何凭证', async () => {
  const service = makeService()
  await service.ingestGateBatch({ batchId: 'D1', events: linkedEvents })
  let bill = service.ledger.currentBill('P1', DATE)
  assert.equal(bill.state, BILL_STATE.PROVISIONAL)
  assert.equal(bill.totals.chargeFen, 510)
  assert.equal(bill.lines[0].kind, LINE_KIND.LINKED)
  assert.equal(service.ledger.listCharges('P1').length, 0)
  assert.equal(service.ledger.listShares('P1').length, 0)

  // 补传触发重算，版本递增
  await service.ingestGateBatch({
    batchId: 'D2',
    events: [{ gate: 'B9', seq: 5, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' }],
  })
  bill = service.ledger.currentBill('P1', DATE)
  assert.equal(bill.version, 2)
  assert.equal(bill.state, BILL_STATE.PROVISIONAL)
})

test('锁账生成不可变原始扣款与原始分成，待查行未处理时拒绝锁账', async () => {
  const service = makeService()
  await service.ingestGateBatch({
    batchId: 'D1',
    events: [
      linkedEvents[0], linkedEvents[1], linkedEvents[2], linkedEvents[3],
      { gate: 'B9', seq: 5, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' },
    ],
  })
  await assert.rejects(() => service.lockBill('P1', DATE), /不能锁账/)

  const forced = await service.lockBill('P1', DATE, { force: true, shareBatchId: 'A-D2' })
  assert.equal(forced.state, BILL_STATE.LOCKED)
  const charges = service.ledger.listCharges('P1')
  assert.equal(charges.reduce((acc, v) => acc + v.fen, 0), 510)
  assert.ok(charges.every(v => v.immutable))
  const shares = service.ledger.listShares('P1')
  const byOp = Object.fromEntries(shares.map(v => [v.operator, v.fen]))
  assert.deepEqual(byOp, { A: 310, B: 200 })
  assert.ok(shares.every(v => v.shareBatchId === 'A-D2'))

  // 账批关账后只读
  const closed = service.ledger.closeShareBatch('A-D2')
  assert.equal(closed.closedVouchers, 2)
  assert.ok(shares.every(v => v.closed))
})

test('锁账后补传成立联程：保留原扣款，产生净退款与运营方差额，queued 不等于到账', async () => {
  const service = makeService()
  const channel = new InMemoryChannel()
  // 先只有两个独立普通行程
  await service.ingestGateBatch({
    batchId: 'D1',
    events: [linkedEvents[0], linkedEvents[1],
      { gate: 'B2', seq: 3, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' },
      { gate: 'B8', seq: 4, token: 'P1', station: 'R06', direction: 'out', at: '2026-12-02T09:40:00+08:00' }],
  })
  await service.lockBill('P1', DATE, { shareBatchId: 'A-D1' })
  assert.equal(service.ledger.currentBill('P1', DATE).totals.chargeFen, 610)
  const originalCharges = service.ledger.listCharges('P1').map(v => v.voucherId)

  // 校时把 B2 认可时间拉回换乘窗口（模拟更正后联程成立）
  await service.addClockAdjustment({ id: 'CLK9', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: -2580 })
  const bill = service.ledger.currentBill('P1', DATE)
  assert.equal(bill.state, BILL_STATE.LOCKED)
  assert.equal(bill.totals.chargeFen, 510)

  // 原始扣款凭证仍在
  assert.deepEqual(service.ledger.listCharges('P1').map(v => v.voucherId), originalCharges)

  // 净退款 610-510=100，此时只是 PLANNED
  const refunds = service.ledger.listRefunds('P1')
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0].fen, 100)
  assert.equal(refunds[0].state, REFUND_STATE.PLANNED)

  // 运营方差额：A 310-350=-40，B 200-260=-60（回冲）
  const adjustments = service.ledger.listShareAdjustments('P1')
  const deltaByOp = Object.fromEntries(adjustments.map(v => [v.operator, v.deltaFen]))
  assert.deepEqual(deltaByOp, { A: -40, B: -60 })

  // 发送退款：渠道只收件
  const dispatched = await service.dispatchDueRefunds('P1', DATE, channel)
  assert.equal(dispatched[0].state, REFUND_STATE.REFUNDING)
  assert.ok(dispatched[0].channelRef)

  // queued 同步后仍未到账，不计入已退
  let synced = await service.syncRefund(refunds[0].claimId, channel)
  assert.equal(synced.state, REFUND_STATE.REFUNDING)
  assert.equal(service.passengerView('P1', DATE).refundedFen, 0)

  // paid 回执到达后才算实际退款
  channel.queueRefundStatus(dispatched[0].channelRef, [{ state: 'paid', fen: 100 }])
  synced = await service.syncRefund(refunds[0].claimId, channel)
  assert.equal(synced.state, REFUND_STATE.PAID)
  assert.equal(service.passengerView('P1', DATE).refundedFen, 100)
})

test('已进入退款中的金额不能再退；同 claimId 重发幂等', async () => {
  const service = makeService()
  const channel = new InMemoryChannel()
  await service.ingestGateBatch({ batchId: 'D1', events: [
    linkedEvents[0], linkedEvents[1],
    { gate: 'B2', seq: 3, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' },
    { gate: 'B8', seq: 4, token: 'P1', station: 'R06', direction: 'out', at: '2026-12-02T09:40:00+08:00' },
  ] })
  await service.lockBill('P1', DATE)
  await service.addClockAdjustment({ id: 'CLK9', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: -2580 })
  const [claim] = service.ledger.listRefunds('P1')
  await service.dispatchDueRefunds('P1', DATE, channel)
  // 再次派发不应产生第二笔渠道请求
  const second = await service.dispatchDueRefunds('P1', DATE, channel)
  assert.equal(second.length, 0)
  assert.equal(channel.refundRequests.size, 1)
  assert.equal(channel.refundRequests.has(claim.claimId), true)

  // 再来一次重算（无金额变化）不会生成重复退款
  await service.addClockAdjustment({ id: 'CLK10', gate: 'A2', firstSeq: 1, lastSeq: 1, offsetSec: 0 })
  assert.equal(service.ledger.listRefunds('P1').length, 1)
})

test('优惠撤销：在途退款先撤回；已到账的不能再扣乘客，转客服，运营方差额照算', async () => {
  // 场景一：已成立联程被设备更正撤掉，应收回升不得再向乘客扣款
  const service = makeService()
  const channel = new InMemoryChannel()
  await service.ingestGateBatch({ batchId: 'D1', events: fixtureStyleEvents })
  // 校时后联程成立再锁账
  await service.addClockAdjustment({ id: 'CLK0', gate: 'A3', firstSeq: 2, lastSeq: 2, offsetSec: 900 })
  await service.lockBill('P1', DATE)
  assert.equal(service.ledger.currentBill('P1', DATE).totals.chargeFen, 510)

  // 设备更正：反向校时抵消，出口回到 08:37，间隔 25 分钟超窗，优惠撤销
  await service.addClockAdjustment({ id: 'CLK12', gate: 'A3', firstSeq: 2, lastSeq: 2, offsetSec: -900 })
  const bill = service.ledger.currentBill('P1', DATE)
  assert.equal(bill.totals.chargeFen, 610, '恢复两段普通票价')
  // 应收变高不得再向乘客扣款 -> 客服复核标记
  const marks = service.ledger.listReviewMarks('P1')
  assert.ok(marks.some(m => m.reasonCode === 'RECHARGE_FORBIDDEN'))
  // 运营方差额按当前核准结果：A +40，B +60
  const deltaByOp = Object.fromEntries(
    service.ledger.listShareAdjustments('P1').map(v => [v.operator, v.deltaFen]))
  assert.deepEqual(deltaByOp, { A: 40, B: 60 })

  // 场景二：先普通后联程产生在途退款，再撤销优惠 -> 先查明能否撤回
  const service2 = makeService()
  const channel2 = new InMemoryChannel()
  await service2.ingestGateBatch({ batchId: 'D1', events: [
    linkedEvents[0], linkedEvents[1],
    { gate: 'B2', seq: 3, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' },
    { gate: 'B8', seq: 4, token: 'P1', station: 'R06', direction: 'out', at: '2026-12-02T09:40:00+08:00' },
  ] })
  await service2.lockBill('P1', DATE)
  await service2.addClockAdjustment({ id: 'CLK12', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: -2580 })
  await service2.dispatchDueRefunds('P1', DATE, channel2)
  const [refund] = service2.ledger.listRefunds('P1')
  assert.equal(refund.state, REFUND_STATE.REFUNDING)

  // 撤销优惠（反向校时恢复窗口外）-> 尝试撤回到途退款（渠道尚未 paid）
  await service2.addClockAdjustment({ id: 'CLK13', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: 2580 })
  const outcomes = await service2.handleDiscountRemoved('P1', DATE, channel2)
  assert.equal(outcomes[0].cancelled, true)
  assert.equal(service2.ledger.listRefunds('P1')[0].state, REFUND_STATE.CANCELLED)
  // 撤销后仍要求补收的部分只能转客服
  assert.ok(service2.ledger.listReviewMarks('P1').some(m => m.reasonCode === 'RECHARGE_FORBIDDEN'))

  // 场景三：退款已 paid 后优惠被撤 -> 不可撤回，转客服，绝不再扣乘客
  const service3 = makeService()
  const channel3 = new InMemoryChannel()
  await service3.ingestGateBatch({ batchId: 'D1', events: [
    linkedEvents[0], linkedEvents[1],
    { gate: 'B2', seq: 3, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' },
    { gate: 'B8', seq: 4, token: 'P1', station: 'R06', direction: 'out', at: '2026-12-02T09:40:00+08:00' },
  ] })
  await service3.lockBill('P1', DATE)
  await service3.addClockAdjustment({ id: 'CLK14', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: -2580 })
  await service3.dispatchDueRefunds('P1', DATE, channel3)
  const [r3] = service3.ledger.listRefunds('P1')
  channel3.queueRefundStatus(r3.channelRef, [{ state: 'paid', fen: 100 }])
  await service3.syncRefund(r3.claimId, channel3)
  await service3.addClockAdjustment({ id: 'CLK15', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: 2580 })
  const outcomes3 = await service3.handleDiscountRemoved('P1', DATE, channel3)
  assert.equal(outcomes3[0].cancelled, false)
  assert.ok(service3.ledger.listReviewMarks('P1').some(m => m.reasonCode === 'REFUND_ALREADY_PAID'))
})

test('外部手机账单已扣金额参与净退款计算，不重复内部扣款', async () => {
  const service = makeService()
  await service.ingestGateBatch({ batchId: 'D1', events: [
    linkedEvents[0], linkedEvents[1],
    { gate: 'B2', seq: 3, token: 'P1', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' },
    { gate: 'B8', seq: 4, token: 'P1', station: 'R06', direction: 'out', at: '2026-12-02T09:40:00+08:00' },
  ] })
  // 下程 B 已在手机账单单独扣 260
  await service.registerExternalCharge({
    paymentRef: 'P1', externalRef: 'PAY02', fen: 260, occurredAt: '2026-12-02T09:41:00+08:00',
  })
  await service.lockBill('P1', DATE)
  // 内部只补 A 的 350
  const internal = service.ledger.listCharges('P1')
  assert.equal(internal.reduce((acc, v) => acc + v.fen, 0), 350)

  // 联程成立后总价 510，已收 610 -> 净退 100
  await service.addClockAdjustment({ id: 'CLK16', gate: 'B2', firstSeq: 3, lastSeq: 3, offsetSec: -2580 })
  const refunds = service.ledger.listRefunds('P1')
  assert.equal(refunds.length, 1)
  assert.equal(refunds[0].fen, 100)
})
