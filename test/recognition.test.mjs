import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventStore } from '../src/domain/events.mjs'
import { FareBook } from '../src/domain/fares.mjs'
import { recognize } from '../src/domain/recognition.mjs'

const fareBook = new FareBook({
  tz: 'Asia/Shanghai',
  gateOwner: { M11: 'A', M14: 'A', R02: 'B', R06: 'B', M99: 'A' },
  single: [
    { operator: 'A', effectiveFrom: '2026-12-01', fen: 350 },
    { operator: 'B', effectiveFrom: '2026-12-01', fen: 260 },
  ],
  linked: [{
    exit: 'M14',
    entrance: 'R02',
    maxMinutes: 18,
    effectiveFrom: '2026-12-01',
    fen: 510,
    shareFen: { A: 310, B: 200 },
  }],
})

function batch(batchId, events, receivedAt) {
  return { batchId, events, receivedAt }
}

function flow(gate, seq, token, station, direction, at) {
  return { gate, seq, token, station, direction, at }
}

function storeWith(events, corrections = []) {
  const store = new EventStore()
  store.ingestBatch(batch('D1', events))
  for (const correction of corrections) store.addCorrection(correction)
  return store
}

test('普通进出站按运营方配对，单侧未配对进入待查且不收费', () => {
  const store = storeWith([
    flow('A2', 1, 'T1', 'M11', 'in', '2026-12-02T08:02:00+08:00'),
    flow('A3', 2, 'T1', 'M14', 'out', '2026-12-02T08:37:00+08:00'),
    flow('B9', 3, 'T1', 'R02', 'in', '2026-12-02T09:30:00+08:00'),
  ])
  const result = recognize('T1', '2026-12-02', store, fareBook)
  assert.equal(result.trips.length, 1)
  assert.equal(result.trips[0].operator, 'A')
  assert.equal(result.trips[0].normalFen, 350)
  assert.equal(result.pendingLegs.length, 1)
  assert.equal(result.pendingLegs[0].reasonCode, 'ENTRY_ONLY')
  assert.equal(result.linkedGroups.length, 0)
})

test('校时只在本设备序号区间内修正认可时间，并把换乘拉回窗口', () => {
  // 原始间隔 25 分钟，A3 序号 2 落在 1..3 区间，+900 秒后变 10 分钟
  const without = storeWith([
    flow('A2', 1, 'T2', 'M11', 'in', '2026-12-02T08:02:00+08:00'),
    flow('A3', 2, 'T2', 'M14', 'out', '2026-12-02T08:37:00+08:00'),
    flow('B2', 3, 'T2', 'R02', 'in', '2026-12-02T09:02:00+08:00'),
    flow('B8', 4, 'T2', 'R06', 'out', '2026-12-02T09:10:00+08:00'),
  ])
  const before = recognize('T2', '2026-12-02', without, fareBook)
  assert.equal(before.linkedGroups.length, 0, '未校时前 25 分钟超出窗口')

  const store = storeWith([
    flow('A2', 1, 'T2', 'M11', 'in', '2026-12-02T08:02:00+08:00'),
    flow('A3', 2, 'T2', 'M14', 'out', '2026-12-02T08:37:00+08:00'),
    flow('B2', 3, 'T2', 'R02', 'in', '2026-12-02T09:02:00+08:00'),
    flow('B8', 4, 'T2', 'R06', 'out', '2026-12-02T09:10:00+08:00'),
  ], [{ id: 'CLK1', gate: 'A3', firstSeq: 1, lastSeq: 3, offsetSec: 900 }])

  const result = recognize('T2', '2026-12-02', store, fareBook)
  assert.equal(result.trips.length, 2)
  assert.equal(result.linkedGroups.length, 1)
  assert.equal(result.linkedGroups[0].state, 'LINKED')
  assert.equal(result.linkedGroups[0].gapSec, 600)
  assert.equal(result.linkedGroups[0].linkedFen, 510)
  assert.deepEqual(result.linkedGroups[0].shareFen, { A: 310, B: 200 })
  // 原始流水仍保留设备时间
  const raw = store.getFlow('A3', 2)
  assert.equal(raw.rawAt, '2026-12-02T08:37:00+08:00')
})

test('校时不能跨越设备序号区间', () => {
  const store = storeWith([
    flow('A2', 1, 'T3', 'M11', 'in', '2026-12-02T08:02:00+08:00'),
    flow('A3', 9, 'T3', 'M14', 'out', '2026-12-02T08:37:00+08:00'),
    flow('B2', 2, 'T3', 'R02', 'in', '2026-12-02T09:02:00+08:00'),
    flow('B8', 3, 'T3', 'R06', 'out', '2026-12-02T09:10:00+08:00'),
  ], [{ id: 'CLK2', gate: 'A3', firstSeq: 1, lastSeq: 5, offsetSec: 900 }])
  const result = recognize('T3', '2026-12-02', store, fareBook)
  assert.equal(result.linkedGroups.length, 0, 'seq=9 不在 1..5 区间，校时不生效')
})

test('换乘窗口含端点：恰好 maxMinutes 仍算联程', () => {
  const store = storeWith([
    flow('A2', 1, 'T4', 'M11', 'in', '2026-12-02T08:00:00+08:00'),
    flow('A3', 2, 'T4', 'M14', 'out', '2026-12-02T08:30:00+08:00'),
    flow('B2', 3, 'T4', 'R02', 'in', '2026-12-02T08:48:00+08:00'),
    flow('B8', 4, 'T4', 'R06', 'out', '2026-12-02T09:00:00+08:00'),
  ])
  const result = recognize('T4', '2026-12-02', store, fareBook)
  assert.equal(result.linkedGroups.length, 1)
  assert.equal(result.linkedGroups[0].gapSec, 18 * 60)
})

test('同一出口可配两段或一入口配两出口时判定歧义，优惠留客服', () => {
  // B 有两个完整行程，两个 R02 入口都落在 M14 出口的 18 分钟窗口附近
  const store = storeWith([
    flow('A2', 1, 'T5', 'M11', 'in', '2026-12-02T08:00:00+08:00'),
    flow('A3', 2, 'T5', 'M14', 'out', '2026-12-02T08:30:00+08:00'),
    flow('B2', 3, 'T5', 'R02', 'in', '2026-12-02T08:40:00+08:00'),
    flow('B8', 4, 'T5', 'R06', 'out', '2026-12-02T08:45:00+08:00'),
    flow('B9', 5, 'T5', 'R02', 'in', '2026-12-02T08:47:00+08:00'),
    flow('B7', 6, 'T5', 'R06', 'out', '2026-12-02T09:05:00+08:00'),
  ])
  const result = recognize('T5', '2026-12-02', store, fareBook)
  assert.equal(result.trips.length, 3)
  assert.ok(result.ambiguityFlags.length >= 1)
  assert.equal(result.ambiguityFlags[0].reasonCode, 'MULTIPLE_LINK_CANDIDATES')
  assert.ok(result.linkedGroups.every(group => group.state === 'WITHHELD'))
  // 没有任何行程被自动标记为已联程
  assert.ok(result.trips.every(trip => trip.linkedGroupId === null))
})

test('闸机批次重发按 gate+seq 识别，不产生重复行程', () => {
  const store = new EventStore()
  const events = [
    flow('A2', 1, 'T6', 'M11', 'in', '2026-12-02T08:02:00+08:00'),
    flow('A3', 2, 'T6', 'M14', 'out', '2026-12-02T08:37:00+08:00'),
  ]
  const first = store.ingestBatch(batch('D1', events))
  const second = store.ingestBatch(batch('D1-RESEND', events))
  assert.equal(first.accepted.length, 2)
  assert.equal(second.accepted.length, 0)
  assert.equal(second.duplicates.length, 2)
  assert.equal(second.duplicates[0].resendCount, 1)
  assert.equal(store.listFlows().length, 2)
})
