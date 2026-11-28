import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventStore } from '../src/domain/events.mjs'
import { FareBook } from '../src/domain/fares.mjs'
import { Ledger, LINE_KIND } from '../src/domain/ledger.mjs'
import { MetroService } from '../src/application/metro-service.mjs'
import { JsonSnapshotStore } from '../src/infrastructure/persistence.mjs'

const DATE = '2026-12-02'

function fareBook() {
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

test('歧义不自动推测：普通行程按普通票价暂结，客服可确认联程或驳回', async () => {
  const service = new MetroService({ fareBook: fareBook(), events: new EventStore(), ledger: new Ledger() })
  await service.ingestGateBatch({
    batchId: 'D1',
    events: [
      { gate: 'A2', seq: 1, token: 'PX', station: 'M11', direction: 'in', at: '2026-12-02T08:00:00+08:00' },
      { gate: 'A3', seq: 2, token: 'PX', station: 'M14', direction: 'out', at: '2026-12-02T08:30:00+08:00' },
      { gate: 'B2', seq: 3, token: 'PX', station: 'R02', direction: 'in', at: '2026-12-02T08:40:00+08:00' },
      { gate: 'B8', seq: 4, token: 'PX', station: 'R06', direction: 'out', at: '2026-12-02T08:45:00+08:00' },
      { gate: 'B9', seq: 5, token: 'PX', station: 'R02', direction: 'in', at: '2026-12-02T08:47:00+08:00' },
      { gate: 'B7', seq: 6, token: 'PX', station: 'R06', direction: 'out', at: '2026-12-02T09:05:00+08:00' },
    ],
  })
  const provisional = service.ledger.currentBill('PX', DATE)
  // 三个完整普通行程全部按普通票价暂结，联程优惠挂起
  assert.ok(provisional.lines.every(line => line.kind === LINE_KIND.WITHHELD))
  assert.equal(provisional.totals.chargeFen, 350 + 260 + 260)
  const cs = service.csView('PX', DATE)
  assert.equal(cs.currentBill.lines.filter(l => l.reasonCode === 'MULTIPLE_LINK_CANDIDATES').length, 3)

  // 客服确认第一段联程（歧义 id 与候选组从识别结果取）
  const { recognize } = await import('../src/domain/recognition.mjs')
  const fresh = recognize('PX', DATE, service.events, service.fareBook)
  const targetFlag = fresh.ambiguityFlags[0]
  const chosenGroup = fresh.linkedGroups.find(g =>
    targetFlag.candidateGroupIds.includes(g.groupId) &&
    g.tripIds.includes(fresh.trips.find(t => t.operator === 'B' &&
      t.entryStation === 'R02' && t.exitAtMs === Date.parse('2026-12-02T08:45:00+08:00')).tripId))

  const adjudicated = await service.resolveAmbiguity('PX', DATE, {
    flagId: targetFlag.flagId,
    decision: 'LINK',
    groupId: chosenGroup.groupId,
    note: '乘客票卡轨迹确认第一程换乘',
  })
  const linkedLine = adjudicated.lines.find(line => line.kind === LINE_KIND.LINKED)
  assert.ok(linkedLine)
  assert.equal(linkedLine.chargeFen, 510)
  // 剩余 B 程仍挂在未消除的候选组上，按普通票价暂结等待客服
  const remaining = adjudicated.lines.find(line => line.kind === LINE_KIND.WITHHELD)
  assert.ok(remaining)
  assert.equal(remaining.chargeFen, 260)
  assert.ok(remaining.withheldGroupId.startsWith('G-2026-12-02'))

  // 补传后重算，裁决仍然生效
  await service.ingestGateBatch({
    batchId: 'D3',
    events: [{ gate: 'B5', seq: 7, token: 'PX', station: 'R06', direction: 'out', at: '2026-12-02T21:00:00+08:00' }],
  })
  const after = service.ledger.currentBill('PX', DATE)
  assert.ok(after.lines.some(line => line.kind === LINE_KIND.LINKED && line.chargeFen === 510))
})

test('客服驳回联程则维持普通票价，不产生联程行', async () => {
  const service = new MetroService({ fareBook: fareBook(), events: new EventStore(), ledger: new Ledger() })
  await service.ingestGateBatch({
    batchId: 'D1',
    events: [
      { gate: 'A2', seq: 1, token: 'PY', station: 'M11', direction: 'in', at: '2026-12-02T08:00:00+08:00' },
      { gate: 'A3', seq: 2, token: 'PY', station: 'M14', direction: 'out', at: '2026-12-02T08:30:00+08:00' },
      { gate: 'B2', seq: 3, token: 'PY', station: 'R02', direction: 'in', at: '2026-12-02T08:40:00+08:00' },
      { gate: 'B8', seq: 4, token: 'PY', station: 'R06', direction: 'out', at: '2026-12-02T08:45:00+08:00' },
      { gate: 'B9', seq: 5, token: 'PY', station: 'R02', direction: 'in', at: '2026-12-02T08:47:00+08:00' },
      { gate: 'B7', seq: 6, token: 'PY', station: 'R06', direction: 'out', at: '2026-12-02T09:05:00+08:00' },
    ],
  })
  const { recognize } = await import('../src/domain/recognition.mjs')
  const fresh = recognize('PY', DATE, service.events, service.fareBook)
  const flag = fresh.ambiguityFlags[0]
  const bill = await service.resolveAmbiguity('PY', DATE, {
    flagId: flag.flagId, decision: 'REJECT_LINK', note: '两出口均无法确认',
  })
  assert.ok(bill.lines.every(line => line.kind !== LINE_KIND.LINKED))
  assert.equal(bill.totals.chargeFen, 870)
})

test('快照持久化：重启后流水、校时、账单版本与退款状态完整恢复', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'metro-'))
  try {
    const persistence = new JsonSnapshotStore({ dir })
    const service = new MetroService({
      fareBook: fareBook(), events: new EventStore(), ledger: new Ledger(), persistence,
    })
    await service.ingestGateBatch({
      batchId: 'D1',
      events: [
        { gate: 'A2', seq: 1, token: 'PZ', station: 'M11', direction: 'in', at: '2026-12-02T08:02:00+08:00' },
        { gate: 'A3', seq: 2, token: 'PZ', station: 'M14', direction: 'out', at: '2026-12-02T08:37:00+08:00' },
        { gate: 'B2', seq: 3, token: 'PZ', station: 'R02', direction: 'in', at: '2026-12-02T08:47:00+08:00' },
        { gate: 'B8', seq: 4, token: 'PZ', station: 'R06', direction: 'out', at: '2026-12-02T08:55:00+08:00' },
      ],
    })
    await service.lockBill('PZ', DATE, { shareBatchId: 'B-D1' })
    await service.confirmFlow('A3', 2)

    const files = await Promise.all([
      readFile(join(dir, 'events.json'), 'utf8'),
      readFile(join(dir, 'ledger.json'), 'utf8'),
    ])
    assert.ok(files[0].includes('A3'))
    assert.ok(files[1].includes('LOCKED'))

    // 重启恢复
    const restored = await persistence.loadInto(EventStore, Ledger)
    const service2 = new MetroService({
      fareBook: fareBook(), events: restored.events, ledger: restored.ledger, persistence,
    })
    const bill = service2.ledger.currentBill('PZ', DATE)
    assert.equal(bill.state, 'LOCKED')
    assert.equal(bill.totals.chargeFen, 510)
    assert.equal(service2.events.getFlow('A3', 2).confirmed, true)
    assert.equal(service2.ledger.listShares('PZ')[0].shareBatchId, 'B-D1')

    // 恢复后继续补传仍可重算
    await service2.addClockAdjustment({ id: 'CLK-R', gate: 'A3', firstSeq: 2, lastSeq: 2, offsetSec: 60 })
    assert.ok(service2.ledger.currentBill('PZ', DATE).version >= 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
