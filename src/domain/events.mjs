// 闸机事件存储（内存仓储，快照可落盘）。
// 不可变原则：
// - 原始扫码流水一旦写入永不修改，(gate, seq) 是设备内重发识别键；
// - 校时记录只追加，且只能覆盖本设备序号区间 [firstSeq, lastSeq]（若带 batchId 还要同批）；
// - “确认”只是给原始流水打确认标记，原始时间与报文始终可回查。

import { parseInstant } from './clock.mjs'

export class EventError extends Error {
  constructor(message, code = 'EVENT_INVALID') {
    super(message)
    this.name = 'EventError'
    this.code = code
  }
}

const DIRECTIONS = new Set(['in', 'out'])

export class EventStore {
  constructor() {
    /** @type {Map<string, RawGateFlow>} key = gate + '#' + seq */
    this.flows = new Map()
    /** @type {Map<string, GateCorrection>} key = correction.id */
    this.corrections = new Map()
    this._flowSeq = 0
    this._correctionSeq = 0
  }

  static flowKey(gate, seq) {
    return `${gate}#${seq}`
  }

  /**
   * 接收一批闸机流水。重发（同 gate+seq）不产生新流水，只记录重发次数。
   * @returns {{ accepted: RawGateFlow[], duplicates: RawGateFlow[], rejected: Array<{payload:object,reason:string}> }}
   */
  ingestBatch(batch) {
    if (!batch || typeof batch !== 'object') throw new EventError('批次必须是对象', 'BATCH_INVALID')
    const batchId = batch.batchId
    if (!batchId || typeof batchId !== 'string') {
      throw new EventError('批次缺少 batchId', 'BATCH_INVALID')
    }
    if (!Array.isArray(batch.events) || batch.events.length === 0) {
      throw new EventError(`批次 ${batchId} 没有流水`, 'BATCH_INVALID')
    }
    const receivedAtMs = batch.receivedAt ? parseInstant(batch.receivedAt) : Date.now()
    const accepted = []
    const duplicates = []
    const rejected = []

    batch.events.forEach((payload, index) => {
      const reason = this._validate(payload)
      if (reason) {
        rejected.push({ payload, reason })
        return
      }
      const key = EventStore.flowKey(payload.gate, payload.seq)
      const existing = this.flows.get(key)
      if (existing) {
        existing.resendCount += 1
        existing.resendBatches.push(batchId)
        duplicates.push(existing)
        return
      }
      const flow = {
        recordId: `F${(++this._flowSeq).toString(10).padStart(6, '0')}`,
        gate: payload.gate,
        seq: payload.seq,
        batchId,
        batchPosition: index,
        paymentRef: payload.paymentRef ?? payload.token,
        station: payload.station,
        direction: payload.direction,
        rawAt: payload.at,
        rawAtMs: parseInstant(payload.at),
        receivedAtMs,
        resendCount: 0,
        resendBatches: [],
        confirmed: false,
        confirmedAtMs: null,
      }
      this.flows.set(key, flow)
      accepted.push(flow)
    })
    return { accepted, duplicates, rejected }
  }

  _validate(payload) {
    if (!payload || typeof payload !== 'object') return '流水不是对象'
    if (!payload.gate || typeof payload.gate !== 'string') return '缺少 gate'
    if (!Number.isInteger(payload.seq) || payload.seq < 0) return 'seq 必须是非负整数'
    if (!payload.token && !payload.paymentRef) return '缺少旅客支付标识 token/paymentRef'
    if (!payload.station || typeof payload.station !== 'string') return '缺少 station'
    if (!DIRECTIONS.has(payload.direction)) return `direction 只能是 in/out，收到 ${payload.direction}`
    if (Number.isNaN(Date.parse(payload.at))) return `无法解析时间 ${payload.at}`
    return null
  }

  /** 确认原始流水（已确认的幂等返回）。确认后原始报文仍可按 recordId 回查。 */
  confirmFlow(gate, seq) {
    const flow = this.flows.get(EventStore.flowKey(gate, seq))
    if (!flow) throw new EventError(`流水 ${gate}#${seq} 不存在`, 'FLOW_NOT_FOUND')
    if (!flow.confirmed) {
      flow.confirmed = true
      flow.confirmedAtMs = Date.now()
    }
    return flow
  }

  confirmByRecordId(recordId) {
    const flow = this.listFlows().find(item => item.recordId === recordId)
    if (!flow) throw new EventError(`流水 ${recordId} 不存在`, 'FLOW_NOT_FOUND')
    return this.confirmFlow(flow.gate, flow.seq)
  }

  /**
   * 追加设备校时。校时只能约束本设备序号区间；带 batchId 时进一步限定同批次。
   */
  addCorrection(record) {
    if (!record || typeof record !== 'object') throw new EventError('校时记录必须是对象', 'CLOCK_INVALID')
    const { id, gate, firstSeq, lastSeq, offsetSec } = record
    if (!id || typeof id !== 'string') throw new EventError('校时记录缺少 id', 'CLOCK_INVALID')
    if (this.corrections.has(id)) throw new EventError(`校时记录 ${id} 重复`, 'CLOCK_DUPLICATE')
    if (!gate || typeof gate !== 'string') throw new EventError('校时记录缺少 gate', 'CLOCK_INVALID')
    if (!Number.isInteger(firstSeq) || !Number.isInteger(lastSeq) || firstSeq > lastSeq) {
      throw new EventError(`校时序号区间非法: ${firstSeq}-${lastSeq}`, 'CLOCK_INVALID')
    }
    if (!Number.isInteger(offsetSec)) throw new EventError('offsetSec 必须是整数秒', 'CLOCK_INVALID')
    const correction = {
      id,
      gate,
      firstSeq,
      lastSeq,
      offsetSec,
      batchId: record.batchId ?? null,
      receivedAtMs: record.receivedAt ? parseInstant(record.receivedAt) : Date.now(),
    }
    this.corrections.set(id, correction)
    return correction
  }

  correctionsFor(gate, seq, batchId = null) {
    return [...this.corrections.values()]
      .filter(item => item.gate === gate &&
        seq >= item.firstSeq && seq <= item.lastSeq &&
        (item.batchId === null || item.batchId === batchId))
      .sort((a, b) => a.receivedAtMs - b.receivedAtMs || a.id.localeCompare(b.id))
  }

  getFlow(gate, seq) {
    return this.flows.get(EventStore.flowKey(gate, seq)) ?? null
  }

  listFlows() {
    return [...this.flows.values()].sort((a, b) => a.receivedAtMs - b.receivedAtMs ||
      a.recordId.localeCompare(b.recordId))
  }

  listCorrections() {
    return [...this.corrections.values()].sort((a, b) => a.receivedAtMs - b.receivedAtMs)
  }

  toSnapshot() {
    return {
      flows: this.listFlows(),
      corrections: this.listCorrections(),
      flowSeq: this._flowSeq,
      correctionSeq: this._correctionSeq,
    }
  }

  static fromSnapshot(snapshot) {
    const store = new EventStore()
    if (!snapshot) return store
    for (const flow of snapshot.flows ?? []) {
      store.flows.set(EventStore.flowKey(flow.gate, flow.seq), { ...flow })
    }
    for (const correction of snapshot.corrections ?? []) {
      store.corrections.set(correction.id, { ...correction })
    }
    store._flowSeq = snapshot.flowSeq ?? store.flows.size
    store._correctionSeq = snapshot.correctionSeq ?? store.corrections.size
    return store
  }
}

/**
 * @typedef {Object} RawGateFlow
 * @property {string} recordId 服务内流水号
 * @property {string} gate 闸机设备号
 * @property {number} seq 设备内序号（重发识别键）
 * @property {string} batchId 上报批次
 * @property {number} batchPosition 批次内位置
 * @property {string} paymentRef 网关给出的旅客支付标识（可关联两家运营方）
 * @property {string} station
 * @property {'in'|'out'} direction
 * @property {string} rawAt 设备原始时间（ISO，永不改写）
 * @property {number} rawAtMs
 * @property {number} receivedAtMs 服务收件时间
 * @property {number} resendCount
 * @property {string[]} resendBatches
 * @property {boolean} confirmed
 * @property {number|null} confirmedAtMs
 *
 * @typedef {Object} GateCorrection
 * @property {string} id
 * @property {string} gate
 * @property {number} firstSeq
 * @property {number} lastSeq
 * @property {number} offsetSec
 * @property {string|null} batchId
 * @property {number} receivedAtMs
 */
