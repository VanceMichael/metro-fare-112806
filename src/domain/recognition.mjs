// 行程识别（纯函数式重算，服务每次重算递增版本号）：
// 1. 认可时间 = 原始时间 + 覆盖本设备序号区间的校时偏移，原始时间保留在流水上；
// 2. 同一运营方按认可时间用栈配对完整普通行程，单侧未配对列为待查；
// 3. 联程只在“双方各有完整普通行程”之间建立，站对与窗口取当日生效规则；
// 4. 换乘窗口含端点；同一行程不得用于两段联程，多候选构成歧义，
//    不能从校时/更正中消除时不推测配对，优惠留给客服，普通行程仍按普通票价暂结。

import {
  accreditedAtMs,
  businessDate,
  transferGapSec,
  withinTransferWindow,
} from './clock.mjs'

export class RecognitionError extends Error {
  constructor(message, code = 'RECOGNITION_INVALID') {
    super(message)
    this.name = 'RecognitionError'
    this.code = code
  }
}

function accreditedView(flow, store) {
  const corrections = store.correctionsFor(flow.gate, flow.seq, flow.batchId)
  return {
    recordId: flow.recordId,
    accreditedAtMs: accreditedAtMs(flow, corrections),
    correctionIds: corrections.map(item => item.id),
  }
}

function pairNormalTrips(flowsOfOperator, operator, date, fareBook) {
  const sorted = [...flowsOfOperator].sort((a, b) =>
    a.view.accreditedAtMs - b.view.accreditedAtMs ||
    a.raw.seq - b.raw.seq ||
    a.raw.recordId.localeCompare(b.raw.recordId))

  const trips = []
  const pendingLegs = []
  const entryStack = []
  let tripIndex = 0

  for (const item of sorted) {
    if (item.raw.direction === 'in') {
      entryStack.push(item)
      continue
    }
    // direction === 'out'
    const entry = entryStack.pop()
    if (!entry) {
      pendingLegs.push({
        legId: `P-${item.raw.recordId}`,
        operator,
        station: item.raw.station,
        direction: 'out',
        accreditedAtMs: item.view.accreditedAtMs,
        recordId: item.raw.recordId,
        reasonCode: 'EXIT_ONLY',
        reason: '只有出站记录，缺少同运营方配对入口，暂不结算，留客服查证',
      })
      continue
    }
    tripIndex += 1
    const tripId = `T-${date}-${operator}-${tripIndex}`
    trips.push({
      tripId,
      operator,
      entryStation: entry.raw.station,
      exitStation: item.raw.station,
      entryAtMs: entry.view.accreditedAtMs,
      exitAtMs: item.view.accreditedAtMs,
      entryRecordId: entry.raw.recordId,
      exitRecordId: item.raw.recordId,
      entryCorrectionIds: entry.view.correctionIds,
      exitCorrectionIds: item.view.correctionIds,
      rawEntryAt: entry.raw.rawAt,
      rawExitAt: item.raw.rawAt,
      normalFen: fareBook.singleFare(
        operator, entry.raw.station, item.raw.station, date),
      linkedGroupId: null,
    })
  }
  for (const entry of entryStack) {
    pendingLegs.push({
      legId: `P-${entry.raw.recordId}`,
      operator: entry.raw.station && fareBook.ownerOf(entry.raw.station),
      station: entry.raw.station,
      direction: 'in',
      accreditedAtMs: entry.view.accreditedAtMs,
      recordId: entry.raw.recordId,
      reasonCode: 'ENTRY_ONLY',
      reason: '只有进站记录，缺少同运营方配对出口，暂不结算，留客服查证',
    })
  }
  return { trips, pendingLegs }
}

/**
 * 在完整普通行程之间建立联程候选图，再做唯一性判定。
 * 节点度 > 1 的连通分量整体视为歧义（含“同一出口匹配两段”的情形）。
 */
function matchLinkedGroups(trips, date, fareBook) {
  const edges = []
  for (const first of trips) {
    for (const second of trips) {
      if (first.operator === second.operator) continue
      if (second.entryAtMs <= first.exitAtMs) continue
      const rule = fareBook.linkedRule(first.exitStation, second.entryStation, date)
      if (!rule) continue
      const gapSec = transferGapSec(first.exitAtMs, second.entryAtMs)
      if (!withinTransferWindow(gapSec, rule.maxMinutes)) continue
      edges.push({ a: first.tripId, b: second.tripId, gapSec, rule })
    }
  }
  edges.sort((x, y) => {
    const ax = trips.find(item => item.tripId === x.a)
    const ay = trips.find(item => item.tripId === y.a)
    return ax.exitAtMs - ay.exitAtMs || x.a.localeCompare(y.a) || x.b.localeCompare(y.b)
  })

  const adjacency = new Map()
  for (const trip of trips) adjacency.set(trip.tripId, new Set())
  edges.forEach(edge => {
    adjacency.get(edge.a)?.add(edge.b)
    adjacency.get(edge.b)?.add(edge.a)
  })

  // 连通分量
  const components = []
  const visited = new Set()
  for (const trip of trips) {
    if (visited.has(trip.tripId)) continue
    const queue = [trip.tripId]
    const component = []
    visited.add(trip.tripId)
    while (queue.length) {
      const node = queue.shift()
      component.push(node)
      for (const neighbor of adjacency.get(node) ?? []) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor)
          queue.push(neighbor)
        }
      }
    }
    if (component.length > 1) components.push(component)
  }

  const linkedGroups = []
  const ambiguityFlags = []
  let groupIndex = 0
  for (const component of components) {
    const componentEdges = edges.filter(edge =>
      component.includes(edge.a) && component.includes(edge.b))
    const ambiguous = component.some(node => (adjacency.get(node)?.size ?? 0) > 1)
    if (ambiguous) {
      const candidateIds = []
      for (const edge of componentEdges) {
        groupIndex += 1
        const groupId = `G-${date}-${groupIndex}`
        candidateIds.push(groupId)
        linkedGroups.push({
          groupId,
          tripIds: [edge.a, edge.b],
          exitStation: edge.rule.exit,
          entranceStation: edge.rule.entrance,
          maxMinutes: edge.rule.maxMinutes,
          gapSec: edge.gapSec,
          linkedFen: edge.rule.fen,
          shareFen: { ...edge.rule.shareFen },
          state: 'WITHHELD',
          reasonCode: 'MULTIPLE_LINK_CANDIDATES',
          reason: '同一票号在换乘窗口内存在多个候选配对，不可推测，联程优惠留客服查证',
        })
      }
      ambiguityFlags.push({
        flagId: `A-${date}-${ambiguityFlags.length + 1}`,
        tripIds: component,
        candidateGroupIds: candidateIds,
        reasonCode: 'MULTIPLE_LINK_CANDIDATES',
        reason: '存在多个落在换乘窗口内的候选出口/入口，需闸机更正或客服查证后才能确定联程',
      })
      continue
    }
    // 干净分量：恰好两个节点一条边
    const edge = componentEdges[0]
    groupIndex += 1
    const groupId = `G-${date}-${groupIndex}`
    linkedGroups.push({
      groupId,
      tripIds: [edge.a, edge.b],
      exitStation: edge.rule.exit,
      entranceStation: edge.rule.entrance,
      maxMinutes: edge.rule.maxMinutes,
      gapSec: edge.gapSec,
      linkedFen: edge.rule.fen,
      shareFen: { ...edge.rule.shareFen },
      state: 'LINKED',
      reasonCode: null,
      reason: '出口与下一程入口落在公布的换乘窗口内，按一次联程结算',
    })
    for (const tripId of [edge.a, edge.b]) {
      const trip = trips.find(item => item.tripId === tripId)
      trip.linkedGroupId = groupId
    }
  }
  return { linkedGroups, ambiguityFlags }
}

/**
 * 识别一个支付标识在一个业务日的全部行程。
 * @param {string} paymentRef
 * @param {string} date YYYY-MM-DD
 * @param {import('./events.mjs').EventStore} store
 * @param {import('./fares.mjs').FareBook} fareBook
 */
export function recognize(paymentRef, date, store, fareBook) {
  const allFlows = store.listFlows().filter(flow => flow.paymentRef === paymentRef)
  const enriched = allFlows.map(raw => ({ raw, view: accreditedView(raw, store) }))
  const onDate = enriched.filter(item =>
    businessDate(item.view.accreditedAtMs, fareBook.tz) === date)

  const byOperator = new Map()
  for (const item of onDate) {
    const operator = fareBook.ownerOf(item.raw.station)
    if (!byOperator.has(operator)) byOperator.set(operator, [])
    byOperator.get(operator).push(item)
  }

  let trips = []
  let pendingLegs = []
  for (const [operator, flows] of byOperator) {
    const result = pairNormalTrips(flows, operator, date, fareBook)
    trips = trips.concat(result.trips)
    pendingLegs = pendingLegs.concat(result.pendingLegs)
  }
  trips.sort((a, b) => a.entryAtMs - b.entryAtMs || a.tripId.localeCompare(b.tripId))

  const { linkedGroups, ambiguityFlags } = matchLinkedGroups(trips, date, fareBook)

  return {
    paymentRef,
    businessDate: date,
    tz: fareBook.tz,
    trips,
    pendingLegs,
    linkedGroups,
    ambiguityFlags,
  }
}

export function recognizeAll(store, fareBook) {
  const paymentRefs = [...new Set(store.listFlows().map(flow => flow.paymentRef))].sort()
  const results = []
  for (const paymentRef of paymentRefs) {
    const dates = [...new Set(store.listFlows()
      .filter(flow => flow.paymentRef === paymentRef)
      .map(flow => businessDate(
        accreditedView(flow, store).accreditedAtMs, fareBook.tz)))]
      .sort()
    for (const date of dates) {
      results.push(recognize(paymentRef, date, store, fareBook))
    }
  }
  return results
}
