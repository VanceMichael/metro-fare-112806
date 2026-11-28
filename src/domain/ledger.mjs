// 清分账本。
// 账单（每个 paymentRef + 业务日一份）允许暂结（PROVISIONAL），重算只追加新版本；
// 锁账（LOCKED）时生成不可变的原始扣款与原始分成凭证，之后只允许差额/退款类凭证。
// 退款是独立状态机：PLANNED -> REFUNDING -> PAID（FAILED/CANCELLED 为终态旁支），
// “渠道已收件(queued)”不等于到账；已进入退款中的金额不能再退；已退金额不能再向乘客扣回。

import { maxZero, nonNegativeFen, sumFen } from './money.mjs'

export class LedgerError extends Error {
  constructor(message, code = 'LEDGER_INVALID') {
    super(message)
    this.name = 'LedgerError'
    this.code = code
  }
}

export const LINE_KIND = Object.freeze({
  NORMAL: 'NORMAL',           // 普通行程，独立收费
  LINKED: 'LINKED',           // 联程，一次结算并按联程分成
  WITHHELD: 'WITHHELD',       // 联程有歧义被留客服，普通程暂按普通票价收
  PENDING_LEG: 'PENDING_LEG', // 单侧未配对，暂不收费
})

export const BILL_STATE = Object.freeze({
  PROVISIONAL: 'PROVISIONAL',
  LOCKED: 'LOCKED',
})

export const REFUND_STATE = Object.freeze({
  PLANNED: 'PLANNED',         // 锁账前重算留下的计划，尚未向渠道发请求
  REFUNDING: 'REFUNDING',     // 渠道已收件（queued），款项未证明到账
  PAID: 'PAID',               // 渠道回执确认到账
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
})

const REFUND_ACTIVE = new Set([REFUND_STATE.PLANNED, REFUND_STATE.REFUNDING])

let voucherSeq = 0
function voucherId(prefix) {
  voucherSeq += 1
  return `${prefix}${voucherSeq.toString(10).padStart(6, '0')}`
}

function tripMap(recognition) {
  const map = new Map()
  for (const trip of recognition.trips) map.set(trip.tripId, trip)
  return map
}

/** 把一次识别结果展开为账单行。 */
function buildLines(recognition, priorLines = []) {
  const tripsById = tripMap(recognition)
  const lines = []
  const usedTripIds = new Set()

  // 1. 已成立联程：两行腿合并为一张联程账单行
  for (const group of recognition.linkedGroups.filter(g => g.state === 'LINKED')) {
    const [firstId, secondId] = group.tripIds
    const first = tripsById.get(firstId)
    const second = tripsById.get(secondId)
    if (!first || !second) {
      throw new LedgerError(`联程 ${group.groupId} 引用了不存在的行程`, 'RECOGNITION_STALE')
    }
    for (const id of group.tripIds) usedTripIds.add(id)
    lines.push({
      lineId: `L-${group.groupId}`,
      kind: LINE_KIND.LINKED,
      tripIds: group.tripIds,
      linkedGroupId: group.groupId,
      operators: [first.operator, second.operator],
      stations: `${first.entryStation}->${first.exitStation} + ${second.entryStation}->${second.exitStation}`,
      chargeFen: group.linkedFen,
      normalSumFen: first.normalFen + second.normalFen,
      shareFen: { ...group.shareFen },
      reasonCode: null,
      reason: group.reason,
      gapSec: group.gapSec,
      collectedVoucherIds: [],
    })
  }

  // 2. 被留客服的联程候选：组成行程各自按普通票价暂结，并挂待查标记
  for (const group of recognition.linkedGroups.filter(g => g.state === 'WITHHELD')) {
    for (const tripId of group.tripIds) {
      if (usedTripIds.has(tripId)) continue
      const trip = tripsById.get(tripId)
      usedTripIds.add(tripId)
      lines.push({
        lineId: `L-${trip.tripId}`,
        kind: LINE_KIND.WITHHELD,
        tripIds: [tripId],
        linkedGroupId: null,
        withheldGroupId: group.groupId,
        operators: [trip.operator],
        stations: `${trip.entryStation}->${trip.exitStation}`,
        chargeFen: trip.normalFen,
        normalSumFen: trip.normalFen,
        shareFen: { [trip.operator]: trip.normalFen },
        reasonCode: group.reasonCode,
        reason: group.reason,
        collectedVoucherIds: [],
      })
    }
  }

  // 3. 剩余完整普通行程
  for (const trip of recognition.trips) {
    if (usedTripIds.has(trip.tripId)) continue
    usedTripIds.add(trip.tripId)
    lines.push({
      lineId: `L-${trip.tripId}`,
      kind: LINE_KIND.NORMAL,
      tripIds: [trip.tripId],
      linkedGroupId: null,
      operators: [trip.operator],
      stations: `${trip.entryStation}->${trip.exitStation}`,
      chargeFen: trip.normalFen,
      normalSumFen: trip.normalFen,
      shareFen: { [trip.operator]: trip.normalFen },
      reasonCode: null,
      reason: '同运营方完整进出站配对，按当日普通站对票价结算',
      collectedVoucherIds: [],
    })
  }

  // 4. 单侧未配对：暂不收费，列入可解释的待查行
  for (const leg of recognition.pendingLegs) {
    lines.push({
      lineId: `L-${leg.legId}`,
      kind: LINE_KIND.PENDING_LEG,
      tripIds: [],
      legId: leg.legId,
      recordId: leg.recordId,
      operators: leg.operator ? [leg.operator] : [],
      stations: leg.station,
      direction: leg.direction,
      chargeFen: 0,
      normalSumFen: 0,
      shareFen: {},
      reasonCode: leg.reasonCode,
      reason: leg.reason,
      collectedVoucherIds: [],
    })
  }

  // 继承已锁版本的收款凭证引用，保证重算后“原始扣款”仍可追溯
  const priorChargeIndex = new Map()
  for (const prior of priorLines) {
    for (const tripId of prior.tripIds) priorChargeIndex.set(tripId, prior)
  }
  for (const line of lines) {
    const inherited = new Set()
    for (const tripId of line.tripIds) {
      const prior = priorChargeIndex.get(tripId)
      if (prior) for (const id of prior.collectedVoucherIds) inherited.add(id)
    }
    line.collectedVoucherIds = [...inherited]
  }
  return lines
}

function billTotals(lines) {
  return {
    chargeFen: sumFen(lines.map(line => line.chargeFen)),
    pendingCount: lines.filter(line =>
      line.kind === LINE_KIND.PENDING_LEG || line.kind === LINE_KIND.WITHHELD).length,
  }
}

export class Ledger {
  constructor() {
    /** @type {Map<string, Bill[]>} key = paymentRef + '|' + businessDate */
    this.bills = new Map()
    /** @type {Map<string, ChargeVoucher>} */
    this.charges = new Map()
    /** @type {Map<string, ShareVoucher>} */
    this.shares = new Map()
    /** @type {Map<string, RefundClaim>} */
    this.refunds = new Map()
    /** @type {Map<string, ShareAdjustmentVoucher>} */
    this.shareAdjustments = new Map()
    /** @type {Map<string, ReviewMark>} */
    this.reviewMarks = new Map()
    /** @type {Map<string, Adjudication>} key = paymentRef|date|flagId */
    this.adjudications = new Map()
    /** 外部手机账单已扣记录，按 paymentRef 归集 */
    this.externalCharges = new Map()
    this._snapshotSeq = voucherSeq
  }

  _key(paymentRef, date) {
    return `${paymentRef}|${date}`
  }

  currentBill(paymentRef, date) {
    const versions = this.bills.get(this._key(paymentRef, date))
    return versions ? versions[versions.length - 1] : null
  }

  billHistory(paymentRef, date) {
    return this.bills.get(this._key(paymentRef, date)) ?? []
  }

  /**
   * 用最新识别结果重算账单。
   * - 暂结阶段：直接产出新版本，不产生渠道/分成凭证；
   * - 锁账后：原始凭证全部保留，按差额生成退款与运营方差额凭证。
   */
  recompute(recognition, reason = { code: 'RECOGNITION', message: '按最新闸机事实重算' }) {
    const key = this._key(recognition.paymentRef, recognition.businessDate)
    const versions = this.bills.get(key) ?? []
    const previous = versions[versions.length - 1] ?? null
    const priorLines = previous?.lines ?? []
    const lines = buildLines(recognition, priorLines)
    const totals = billTotals(lines)

    const bill = {
      billId: `B-${recognition.paymentRef}-${recognition.businessDate}`,
      paymentRef: recognition.paymentRef,
      businessDate: recognition.businessDate,
      version: versions.length + 1,
      state: previous?.state ?? BILL_STATE.PROVISIONAL,
      lines,
      totals,
      reason,
      computedAtMs: Date.now(),
      lockedAtMs: previous?.lockedAtMs ?? null,
    }
    this._allocateExternal(bill)
    versions.push(bill)
    this.bills.set(key, versions)

    if (bill.state === BILL_STATE.LOCKED) {
      this._settleLockedDifference(bill, previous, reason)
    }
    return bill
  }

  /** 登记外部手机账单已扣款（下程先扣费、上程出站后到的情形）。 */
  registerExternalCharge({ paymentRef, externalRef, fen: amount, occurredAt, lineId = null }) {
    nonNegativeFen(amount)
    const list = this.externalCharges.get(paymentRef) ?? []
    if (list.some(item => item.externalRef === externalRef)) {
      throw new LedgerError(`外部扣款 ${externalRef} 已登记`, 'EXTERNAL_DUPLICATE')
    }
    const record = {
      externalRef,
      paymentRef,
      fen: amount,
      occurredAtMs: occurredAt ? Date.parse(occurredAt) : Date.now(),
      matchedLineId: lineId,
      matchedVoucherIds: [],
    }
    list.push(record)
    this.externalCharges.set(paymentRef, list)
    return record
  }

  listExternalCharges(paymentRef) {
    return this.externalCharges.get(paymentRef) ?? []
  }

  /**
   * 把外部已扣金额按账单行摊配（外部系统按行程逐笔扣，服务按行对齐）。
   * 单笔外部扣款可跨行拆分：每行外部摊配以该行应收为封顶，余额顺延下一行，
   * 避免整笔扣在一行导致其他行重复内部收款。
   */
  _allocateExternal(bill) {
    const records = this.listExternalCharges(bill.paymentRef)
      .sort((a, b) => a.occurredAtMs - b.occurredAtMs || a.externalRef.localeCompare(b.externalRef))
    // 显式指定行的扣款先锁定，剩余进入公共池
    const pool = []
    for (const record of records) {
      pool.push({ record, remaining: record.fen, assignedLineIds: [] })
    }
    for (const line of bill.lines) {
      let need = line.chargeFen
      const matched = []
      // 显式指定本行的外部扣款优先
      for (const entry of pool) {
        if (entry.record.matchedLineId === line.lineId && entry.remaining > 0) {
          const used = Math.min(entry.remaining, need)
          entry.remaining -= used
          need -= used
          matched.push({ ref: entry.record.externalRef, fen: used })
          entry.assignedLineIds.push(line.lineId)
        }
      }
      // 公共池按时间顺序补足
      for (const entry of pool) {
        if (need <= 0) break
        if (entry.record.matchedLineId || entry.remaining <= 0) continue
        const used = Math.min(entry.remaining, need)
        entry.remaining -= used
        need -= used
        matched.push({ ref: entry.record.externalRef, fen: used })
        entry.assignedLineIds.push(line.lineId)
      }
      line.externalFen = sumFen(matched.map(item => item.fen))
      line.externalRefs = [...new Set(matched.map(item => item.ref))]
    }
    // 回写每条外部扣款的摊配明细（超出全部应收的部分留在 remaining，供客服核对）
    for (const entry of pool) {
      entry.record.allocatedFen = entry.record.fen - entry.remaining
      entry.record.unallocatedFen = entry.remaining
      entry.record.matchedVoucherIds = [...new Set(entry.assignedLineIds)]
    }
  }

  /**
   * 锁账：账单不得再含未配对待查行；歧义留客服行允许按普通票价锁。
   * 生成不可变原始扣款与原始分成凭证。
   */
  lock(paymentRef, date, { shareBatchId = null, force = false } = {}) {
    const bill = this.currentBill(paymentRef, date)
    if (!bill) throw new LedgerError(`账单 ${paymentRef} ${date} 不存在`, 'BILL_NOT_FOUND')
    if (bill.state === BILL_STATE.LOCKED) return bill
    const unresolved = bill.lines.filter(line => line.kind === LINE_KIND.PENDING_LEG)
    if (unresolved.length && !force) {
      throw new LedgerError(
        `账单仍有 ${unresolved.length} 条单侧未配对待查行，不能锁账；请客服查证或显式 force`,
        'BILL_HAS_PENDING',
      )
    }

    for (const line of bill.lines) {
      if (line.chargeFen <= 0) continue
      // 外部手机账单已扣的部分不再内部重复扣，内部凭证只补差额
      const externalCover = Math.min(line.externalFen ?? 0, line.chargeFen)
      const internalFen = line.chargeFen - externalCover
      if (internalFen > 0) {
        const charge = {
          voucherId: voucherId('C'),
          kind: 'CHARGE',
          paymentRef,
          businessDate: date,
          lineId: line.lineId,
          tripIds: [...line.tripIds],
          fen: internalFen,
          basis: line.kind,
          externalCoverFen: externalCover,
          immutable: true,
          createdAtMs: Date.now(),
        }
        this.charges.set(charge.voucherId, charge)
        line.collectedVoucherIds.push(charge.voucherId)
      } else {
        line.collectedExternalFen = externalCover
      }

      for (const [operator, shareFenValue] of Object.entries(line.shareFen)) {
        const share = {
          voucherId: voucherId('S'),
          kind: 'SHARE',
          paymentRef,
          businessDate: date,
          lineId: line.lineId,
          operator,
          fen: shareFenValue,
          basis: line.kind,
          shareBatchId,
          immutable: true,
          closed: false,
          createdAtMs: Date.now(),
        }
        this.shares.set(share.voucherId, share)
      }
    }

    bill.state = BILL_STATE.LOCKED
    bill.lockedAtMs = Date.now()
    bill.shareBatchId = shareBatchId
    return bill
  }

  _priorLockedBill(bill) {
    const versions = this.bills.get(this._key(bill.paymentRef, bill.businessDate))
    const locked = versions.filter(item => item.state === BILL_STATE.LOCKED)
    return locked.length >= 2 ? locked[locked.length - 2] : null
  }

  /** 锁账后重算：保留原始凭证，产出净退款与运营方差额。 */
  _settleLockedDifference(bill, previousLocked, reason) {
    const prior = previousLocked ?? this._priorLockedBill(bill)
    if (!prior) return
    const paymentRef = bill.paymentRef
    const date = bill.businessDate

    const operatorDelta = new Map()
    let priorTotal = 0
    let currentTotal = 0

    for (const line of prior.lines) {
      priorTotal += line.chargeFen
      for (const [op, value] of Object.entries(line.shareFen)) {
        operatorDelta.set(op, (operatorDelta.get(op) ?? 0) - value)
      }
    }
    for (const line of bill.lines) {
      currentTotal += line.chargeFen
      for (const [op, value] of Object.entries(line.shareFen)) {
        operatorDelta.set(op, (operatorDelta.get(op) ?? 0) + value)
      }
    }

    // ---- 乘客侧净退款：应收减少才退；应收增加不得再向乘客扣 ----
    const collectedTotal = this._collectedTotal(paymentRef, date)
    const refundedTotal = this._refundedTotal(paymentRef, date)
    const activeRefundTotal = this._activeRefundTotal(paymentRef, date)
    const refundableNow = maxZero(collectedTotal - refundedTotal - activeRefundTotal)
    const desiredRefund = maxZero(priorTotal - currentTotal)
    const newRefund = Math.min(desiredRefund, refundableNow)

    if (currentTotal > priorTotal) {
      this._addReviewMark({
        paymentRef,
        businessDate: date,
        reasonCode: 'RECHARGE_FORBIDDEN',
        reason: '重算后应收高于已收，已退/已扣差额不能再向乘客扣回，转客服复核',
        detail: { priorTotal, currentTotal },
      })
    }

    if (newRefund > 0) {
      const claim = {
        claimId: voucherId('RF'),
        kind: 'REFUND',
        paymentRef,
        businessDate: date,
        fen: newRefund,
        state: REFUND_STATE.PLANNED,
        reasonCode: reason.code,
        reason: reason.message,
        channelRef: null,
        channelAck: null,
        paidFen: 0,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
        history: [{ atMs: Date.now(), state: REFUND_STATE.PLANNED, note: reason.message }],
      }
      this.refunds.set(claim.claimId, claim)
    }

    // ---- 运营方差额：按当前核准结果处理（有符号，含回冲）----
    for (const [operator, deltaFen] of operatorDelta.entries()) {
      if (deltaFen === 0) continue
      const record = {
        voucherId: voucherId('SA'),
        kind: 'SHARE_ADJUSTMENT',
        paymentRef,
        businessDate: date,
        operator,
        deltaFen,
        state: 'PLANNED',
        channelAck: null,
        reasonCode: reason.code,
        reason: reason.message,
        createdAtMs: Date.now(),
      }
      this._appendShareAdjustment(record)
    }
  }

  _appendShareAdjustment(record) {
    this.shareAdjustments.set(record.voucherId, record)
  }

  _addReviewMark(mark) {
    const id = voucherId('RV')
    this.reviewMarks.set(id, { markId: id, createdAtMs: Date.now(), ...mark })
  }

  _collectedTotal(paymentRef, date) {
    const internal = sumFen([...this.charges.values()]
      .filter(v => v.paymentRef === paymentRef && v.businessDate === date)
      .map(v => v.fen))
    const external = sumFen(this.listExternalCharges(paymentRef).map(v => v.fen))
    return internal + external
  }

  _refundedTotal(paymentRef, date) {
    return sumFen([...this.refunds.values()]
      .filter(v => v.paymentRef === paymentRef && v.businessDate === date &&
        v.state === REFUND_STATE.PAID)
      .map(v => v.paidFen || v.fen))
  }

  _activeRefundTotal(paymentRef, date) {
    return sumFen([...this.refunds.values()]
      .filter(v => v.paymentRef === paymentRef && v.businessDate === date &&
        REFUND_ACTIVE.has(v.state))
      .map(v => v.fen))
  }

  /** 向支付渠道发送一笔 PLANNED 退款；同 claimId 幂等。 */
  async dispatchRefund(claimId, channel) {
    const claim = this.refunds.get(claimId)
    if (!claim) throw new LedgerError(`退款 ${claimId} 不存在`, 'REFUND_NOT_FOUND')
    if (claim.state !== REFUND_STATE.PLANNED) return claim
    const ack = await channel.requestRefund({
      claimId: claim.claimId,
      paymentRef: claim.paymentRef,
      fen: claim.fen,
    })
    claim.channelRef = ack.ref
    claim.channelAck = ack
    claim.state = REFUND_STATE.REFUNDING
    claim.updatedAtMs = Date.now()
    claim.history.push({
      atMs: Date.now(),
      state: REFUND_STATE.REFUNDING,
      note: `渠道已收件 ref=${ack.ref} state=${ack.state}；queued 不代表到账`,
    })
    return claim
  }

  /** 拉取渠道退款回执；queued 保持 REFUNDING，paid 才确认到账。 */
  async syncRefund(claimId, channel) {
    const claim = this.refunds.get(claimId)
    if (!claim) throw new LedgerError(`退款 ${claimId} 不存在`, 'REFUND_NOT_FOUND')
    if (![REFUND_STATE.REFUNDING, REFUND_STATE.FAILED].includes(claim.state)) return claim
    const status = await channel.fetchRefund(claim.channelRef)
    claim.channelAck = { ...claim.channelAck, lastStatus: status }
    claim.updatedAtMs = Date.now()
    if (status.state === 'paid') {
      claim.state = REFUND_STATE.PAID
      claim.paidFen = status.fen ?? claim.fen
      claim.history.push({ atMs: Date.now(), state: REFUND_STATE.PAID, note: '渠道回执确认到账' })
    } else if (status.state === 'failed') {
      claim.state = REFUND_STATE.FAILED
      claim.history.push({ atMs: Date.now(), state: REFUND_STATE.FAILED, note: status.reason ?? '渠道失败' })
    }
    return claim
  }

  /**
   * 设备更正撤掉优惠时，先查明在途旧退款能否撤回。
   * REFUNDING 走渠道撤回接口；PAID 不可撤回，转客服且不得再向乘客扣款。
   */
  async attemptCancelRefund(claimId, channel) {
    const claim = this.refunds.get(claimId)
    if (!claim) throw new LedgerError(`退款 ${claimId} 不存在`, 'REFUND_NOT_FOUND')
    if (claim.state === REFUND_STATE.PAID) {
      this._addReviewMark({
        paymentRef: claim.paymentRef,
        businessDate: claim.businessDate,
        reasonCode: 'REFUND_ALREADY_PAID',
        reason: '退款已到账，优惠撤销后不能直接再向乘客扣款，由客服标记复核；运营方差额按当前核准结果处理',
        detail: { claimId, fen: claim.paidFen },
      })
      return { cancelled: false, claim }
    }
    if (claim.state === REFUND_STATE.PLANNED) {
      claim.state = REFUND_STATE.CANCELLED
      claim.updatedAtMs = Date.now()
      claim.history.push({ atMs: Date.now(), state: REFUND_STATE.CANCELLED, note: '尚未发送渠道，本地撤回' })
      return { cancelled: true, claim }
    }
    if (claim.state === REFUND_STATE.REFUNDING) {
      const result = await channel.cancelRefund(claim.channelRef, { claimId })
      claim.updatedAtMs = Date.now()
      if (result.cancelled) {
        claim.state = REFUND_STATE.CANCELLED
        claim.history.push({ atMs: Date.now(), state: REFUND_STATE.CANCELLED, note: result.note ?? '渠道撤回成功' })
      } else {
        this._addReviewMark({
          paymentRef: claim.paymentRef,
          businessDate: claim.businessDate,
          reasonCode: 'REFUND_CANCEL_UNAVAILABLE',
          reason: result.note ?? '渠道不支持撤回或款项已出，转客服复核；不得再向乘客扣款',
          detail: { claimId, channelRef: claim.channelRef },
        })
      }
      return { cancelled: result.cancelled, claim }
    }
    return { cancelled: false, claim }
  }

  /** 运营方差额回执（可能延迟）。 */
  syncShareAdjustment(voucherId, ack) {
    const voucher = this.shareAdjustments.get(voucherId)
    if (!voucher) throw new LedgerError(`差额凭证 ${voucherId} 不存在`, 'ADJUSTMENT_NOT_FOUND')
    voucher.channelAck = ack
    voucher.state = ack.state === 'accepted' ? 'ACCEPTED' : 'REJECTED'
    return voucher
  }

  /** 分成账批关账：closed 后原分成只读。 */
  closeShareBatch(shareBatchId) {
    let count = 0
    for (const share of this.shares.values()) {
      if (share.shareBatchId === shareBatchId) {
        share.closed = true
        count += 1
      }
    }
    return { shareBatchId, closedVouchers: count }
  }

  listRefunds(paymentRef, date = null) {
    return [...this.refunds.values()]
      .filter(v => v.paymentRef === paymentRef && (date === null || v.businessDate === date))
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
  }

  listReviewMarks(paymentRef = null) {
    return [...this.reviewMarks.values()]
      .filter(mark => paymentRef === null || mark.paymentRef === paymentRef)
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
  }

  /** 记录客服对联程歧义的裁决（同一标记重复裁决以最新为准，历史留痕）。 */
  recordAdjudication(paymentRef, date, flagId, decision, { groupId = null, note = '' } = {}) {
    const key = `${paymentRef}|${date}|${flagId}`
    const previous = this.adjudications.get(key)
    const record = {
      key,
      paymentRef,
      businessDate: date,
      flagId,
      decision,
      groupId,
      note,
      atMs: Date.now(),
      supersedes: previous?.atMs ?? null,
    }
    this.adjudications.set(key, record)
    return record
  }

  listAdjudications(paymentRef = null, date = null) {
    return [...this.adjudications.values()]
      .filter(item => (paymentRef === null || item.paymentRef === paymentRef) &&
        (date === null || item.businessDate === date))
      .sort((a, b) => a.atMs - b.atMs)
  }

  listShareAdjustments(paymentRef, date = null) {
    return [...this.shareAdjustments.values()]
      .filter(v => v.paymentRef === paymentRef && (date === null || v.businessDate === date))
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
  }

  listCharges(paymentRef, date = null) {
    return [...this.charges.values()]
      .filter(v => v.paymentRef === paymentRef && (date === null || v.businessDate === date))
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
  }

  listShares(paymentRef, date = null) {
    return [...this.shares.values()]
      .filter(v => v.paymentRef === paymentRef && (date === null || v.businessDate === date))
      .sort((a, b) => a.createdAtMs - b.createdAtMs)
  }

  toSnapshot() {
    return {
      bills: [...this.bills].map(([key, versions]) => [key, versions]),
      charges: [...this.charges],
      shares: [...this.shares],
      refunds: [...this.refunds],
      shareAdjustments: [...this.shareAdjustments],
      reviewMarks: [...this.reviewMarks],
      adjudications: [...this.adjudications],
      externalCharges: [...this.externalCharges],
      voucherSeq,
    }
  }

  static fromSnapshot(snapshot) {
    const ledger = new Ledger()
    if (!snapshot) return ledger
    for (const [key, versions] of snapshot.bills ?? []) ledger.bills.set(key, versions)
    for (const [id, value] of snapshot.charges ?? []) ledger.charges.set(id, value)
    for (const [id, value] of snapshot.shares ?? []) ledger.shares.set(id, value)
    for (const [id, value] of snapshot.refunds ?? []) ledger.refunds.set(id, value)
    for (const [id, value] of snapshot.shareAdjustments ?? []) ledger.shareAdjustments.set(id, value)
    for (const [id, value] of snapshot.reviewMarks ?? []) ledger.reviewMarks.set(id, value)
    for (const [id, value] of snapshot.adjudications ?? []) ledger.adjudications.set(id, value)
    for (const [id, value] of snapshot.externalCharges ?? []) ledger.externalCharges.set(id, value)
    voucherSeq = snapshot.voucherSeq ?? voucherSeq
    return ledger
  }
}

/**
 * @typedef {Object} ChargeVoucher
 * @property {string} voucherId
 * @property {'CHARGE'} kind
 * @property {string} paymentRef
 * @property {string} businessDate
 * @property {string} lineId
 * @property {string[]} tripIds
 * @property {number} fen
 * @property {string} basis
 * @property {boolean} immutable
 *
 * @typedef {Object} ShareVoucher
 * @property {string} voucherId
 * @property {'SHARE'} kind
 * @property {string} operator
 * @property {number} fen
 * @property {string} basis
 * @property {string|null} shareBatchId
 * @property {boolean} immutable
 * @property {boolean} closed
 *
 * @typedef {Object} RefundClaim
 * @property {string} claimId
 * @property {string} paymentRef
 * @property {string} businessDate
 * @property {number} fen
 * @property {keyof REFUND_STATE} state
 * @property {string|null} channelRef
 * @property {object|null} channelAck
 * @property {number} paidFen
 * @property {Array<{atMs:number,state:string,note:string}>} history
 *
 * @typedef {Object} ShareAdjustmentVoucher
 * @property {string} voucherId
 * @property {string} operator
 * @property {number} deltaFen 有符号：正补付、负回冲
 * @property {'PLANNED'|'ACCEPTED'|'REJECTED'} state
 * @property {object|null} channelAck
 *
 * @typedef {Object} ReviewMark
 * @property {string} markId
 * @property {string} paymentRef
 * @property {string} reasonCode
 * @property {string} reason
 */
