import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'
import { HttpPartnerChannel } from '../src/infrastructure/channel.mjs'
import { EventStore } from '../src/domain/events.mjs'
import { Ledger } from '../src/domain/ledger.mjs'
import { fareBookFromFixture } from '../src/domain/fares.mjs'
import { MetroService } from '../src/application/metro-service.mjs'
import { createHttpServer } from '../src/interfaces/http-server.mjs'

const DATE = '2026-12-02'

async function setup() {
  const [fareFixture, gates, corrections, contract] = await Promise.all([
    readFile(new URL('../fixtures/fare.json', import.meta.url), 'utf8').then(JSON.parse),
    readFile(new URL('../fixtures/gates.json', import.meta.url), 'utf8').then(JSON.parse),
    readFile(new URL('../fixtures/clock-adjustments.json', import.meta.url), 'utf8').then(JSON.parse),
    loadPartnerContract(),
  ])
  const partner = createPartner(contract)
  partner.listen(0, '127.0.0.1')
  await once(partner, 'listening')
  const partnerBase = `http://127.0.0.1:${partner.address().port}`
  const channel = new HttpPartnerChannel({ baseUrl: partnerBase })

  const service = new MetroService({
    fareBook: fareBookFromFixture(fareFixture),
    events: new EventStore(),
    ledger: new Ledger(),
  })
  const server = createHttpServer({ service, channel })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`

  return {
    base, partnerBase, service, channel, gates, corrections,
    close: () => Promise.all([
      new Promise(resolve => server.close(resolve)),
      new Promise(resolve => partner.close(resolve)),
    ]),
  }
}

test('端到端：断网补传 -> 校时落窗 -> 联程暂结 -> 锁账 -> 退款全链路（对接真实HTTP对接方）', async t => {
  const env = await setup()
  t.after(env.close)
  const { base, service, gates, corrections } = env

  // 1. 闸机先到前四笔：A、B 各一段完整普通行程（25 分钟间隔暂不联程）
  const firstBatch = await fetch(`${base}/gate-batches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ batchId: 'G-BATCH-1', events: gates.slice(0, 4) }),
  })
  assert.equal(firstBatch.status, 202)
  const firstBody = await firstBatch.json()
  assert.equal(firstBody.accepted.length, 4)

  let passenger = await (await fetch(`${base}/passengers/TR4/bills/${DATE}`)).json()
  assert.equal(passenger.state, 'PROVISIONAL')
  assert.equal(passenger.lines.filter(l => l.kind === 'NORMAL').length, 2)
  assert.equal(passenger.totalDueFen, 610)

  // 2. 同批次重发（模拟闸机断网重试）-> 全部识别为重发
  const resend = await (await fetch(`${base}/gate-batches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ batchId: 'G-BATCH-1-RESEND', events: gates.slice(0, 4) }),
  })).json()
  assert.equal(resend.accepted.length, 0)
  assert.equal(resend.duplicates.length, 4)

  // 3. 迟到的第五笔补传（B9 R02 入口，暂无配对出口）-> 待查行，乘客可见原因
  await fetch(`${base}/gate-batches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ batchId: 'G-BATCH-2', events: [gates[4]] }),
  }).then(r => { assert.equal(r.status, 202); return r.json() })
  passenger = await (await fetch(`${base}/passengers/TR4/bills/${DATE}`)).json()
  const pending = passenger.lines.find(line => line.kind === 'PENDING_LEG')
  assert.ok(pending)
  assert.equal(pending.reasonCode, 'ENTRY_ONLY')

  // 4. 校时前：A3 出口 08:37 -> R02 入口 09:02 间隔 25 分钟，超 18 分钟窗口
  assert.equal(passenger.lines.filter(l => l.kind === 'NORMAL').length, 2)

  // 5. 设备校时 CLK52（A3 seq55-57 覆盖 seq56，+900 秒），认可出口 08:52，间隔 10 分钟落窗
  const adj = await (await fetch(`${base}/clock-adjustments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(corrections[0]),
  })).json()
  assert.deepEqual(adj.affectedPaymentRefs, ['TR4'])
  passenger = await (await fetch(`${base}/passengers/TR4/bills/${DATE}`)).json()
  assert.equal(passenger.totalDueFen, 510)
  const linked = passenger.lines.find(l => l.kind === 'LINKED')
  assert.ok(linked)

  // 原始流水仍可回查，且保留设备原始时间
  const cs = await (await fetch(`${base}/cs/passengers/TR4/bills/${DATE}`)).json()
  const a3 = cs.rawFlows.find(f => f.gate === 'A3' && f.seq === 56)
  assert.equal(a3.rawAt, '2026-12-02T08:37:00+08:00')
  assert.equal(a3.accreditedAt, '2026-12-02T00:52:00.000Z')
  assert.deepEqual(a3.correctionIds, ['CLK52'])

  // 6. 手机账单已先扣下程 B 的 260（上程出站后才传到的情形）
  const ext = await (await fetch(`${base}/external-charges`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      paymentRef: 'TR4', externalRef: 'PAY02', fen: 260,
      occurredAt: '2026-12-02T09:11:00+08:00',
    }),
  })).json()
  assert.equal(ext.externalRef, 'PAY02')

  // 7. 锁账：存在 B9 单侧待查行，客服显式 force 后锁账；
  //    内部只补 250（510-260 外部已扣），分成按联程 310/200
  const lockRes = await fetch(`${base}/bills/TR4/${DATE}/lock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ shareBatchId: 'A-D2', force: true }),
  })
  assert.equal(lockRes.status, 200)
  const locked = await lockRes.json()
  assert.equal(locked.state, 'LOCKED')
  const internalCharges = service.ledger.listCharges('TR4')
  assert.equal(internalCharges.reduce((a, v) => a + v.fen, 0), 250)
  const shares = Object.fromEntries(service.ledger.listShares('TR4').map(v => [v.operator, v.fen]))
  assert.deepEqual(shares, { A: 310, B: 200 })

  // 8. 模拟锁账前若按普通价收款的净退款：构造第二支付标识走 610->510
  await fetch(`${base}/gate-batches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      batchId: 'G-BATCH-X',
      events: [
        { gate: 'A2', seq: 101, token: 'TR9', station: 'M11', direction: 'in', at: '2026-12-02T08:02:00+08:00' },
        { gate: 'A3', seq: 102, token: 'TR9', station: 'M14', direction: 'out', at: '2026-12-02T08:37:00+08:00' },
        { gate: 'B2', seq: 103, token: 'TR9', station: 'R02', direction: 'in', at: '2026-12-02T09:30:00+08:00' },
        { gate: 'B8', seq: 104, token: 'TR9', station: 'R06', direction: 'out', at: '2026-12-02T09:40:00+08:00' },
      ],
    }),
  })
  await fetch(`${base}/bills/TR9/${DATE}/lock`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  assert.equal(service.ledger.currentBill('TR9', DATE).totals.chargeFen, 610)
  // 校时把 B2 拉回窗口 -> 锁账后重算，净退 100
  await fetch(`${base}/clock-adjustments`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'CLK-X', gate: 'B2', firstSeq: 103, lastSeq: 103, offsetSec: -2580 }),
  })
  const dispatch = await (await fetch(`${base}/bills/TR9/${DATE}/refunds/dispatch`, {
    method: 'POST',
  })).json()
  assert.equal(dispatch.dispatched[0].fen, 100)
  assert.equal(dispatch.dispatched[0].state, 'REFUNDING')
  const claimId = dispatch.dispatched[0].claimId

  // 对接方第一次查询仍是 queued -> 未到账
  let sync = await (await fetch(`${base}/refunds/${claimId}/sync`, { method: 'POST' })).json()
  assert.equal(sync.state, 'REFUNDING')
  // 第二次查询 paid -> 实际到账
  sync = await (await fetch(`${base}/refunds/${claimId}/sync`, { method: 'POST' })).json()
  assert.equal(sync.state, 'PAID')
  assert.equal(sync.paidFen, 100)

  // 客服视图能解释历史结算差异与未到账情况
  const cs9 = await (await fetch(`${base}/cs/passengers/TR9/bills/${DATE}`)).json()
  assert.equal(cs9.refundSummary.paidFen, 100)
  assert.equal(cs9.refundSummary.inFlightFen, 0)
  assert.ok(cs9.settlementDifferenceNote.whyDifferent.length >= 1)
  assert.deepEqual(
    Object.fromEntries(cs9.shareAdjustments.map(a => [a.operator, a.deltaFen])),
    { A: -40, B: -60 },
  )

  // 分成账批关账后原分成只读
  const closed = await (await fetch(`${base}/share-batches/A-D2/close`, { method: 'POST' })).json()
  assert.equal(closed.closedVouchers, 2)
  assert.ok(service.ledger.listShares('TR4').every(v => v.closed))
})

test('端到端：歧义候选不自动配对，客服裁决后才给联程优惠', async t => {
  const env = await setup()
  t.after(env.close)
  const { base } = env

  await fetch(`${base}/gate-batches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      batchId: 'G-AMB',
      events: [
        { gate: 'A2', seq: 1, token: 'TR7', station: 'M11', direction: 'in', at: '2026-12-02T08:00:00+08:00' },
        { gate: 'A3', seq: 2, token: 'TR7', station: 'M14', direction: 'out', at: '2026-12-02T08:30:00+08:00' },
        { gate: 'B2', seq: 3, token: 'TR7', station: 'R02', direction: 'in', at: '2026-12-02T08:40:00+08:00' },
        { gate: 'B8', seq: 4, token: 'TR7', station: 'R06', direction: 'out', at: '2026-12-02T08:45:00+08:00' },
        { gate: 'B9', seq: 5, token: 'TR7', station: 'R02', direction: 'in', at: '2026-12-02T08:47:00+08:00' },
        { gate: 'B7', seq: 6, token: 'TR7', station: 'R06', direction: 'out', at: '2026-12-02T09:05:00+08:00' },
      ],
    }),
  })
  const csBefore = await (await fetch(`${base}/cs/passengers/TR7/bills/${DATE}`)).json()
  assert.ok(csBefore.currentBill.lines.every(l => l.kind === 'WITHHELD'))

  // 客服裁决确认联程
  const flagId = 'A-2026-12-02-1'
  const bill = await (await fetch(`${base}/bills/TR7/${DATE}/adjudications`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ flagId, decision: 'LINK', note: '客服查证' }),
  })).json()
  assert.equal(bill.lines.filter(l => l.kind === 'LINKED').length, 1)
  assert.equal(bill.totals.chargeFen, 510 + 260)
})
