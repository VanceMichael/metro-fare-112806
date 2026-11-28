// 应用服务：编排闸机收件 -> 认可时间 -> 行程识别 -> 暂结/锁账 -> 退款与分成差额。
// 每次事实变化（补传、校时、闸机更正、客服裁决）都触发整组行程重算，
// 锁账前重算覆盖暂结版本；锁账后重算保留原始凭证并走差额/退款。

import { EventStore } from '../domain/events.mjs'
import { Ledger, REFUND_STATE } from '../domain/ledger.mjs'
import { recognize, recognizeAll } from '../domain/recognition.mjs'
import { accreditedAtMs, businessDate } from '../domain/clock.mjs'

export class ServiceError extends Error {
  constructor(message, code = 'SERVICE_ERROR', details = null) {
    super(message)
    this.name = 'ServiceError'
    this.code = code
    this.details = details
  }
}

export class MetroService {
  constructor({ fareBook, events = new EventStore(), ledger = new Ledger(), persistence = null }) {
    this.fareBook = fareBook
    this.events = events
    this.ledger = ledger
    this.persistence = persistence
  }

  async _persist() {
    if (this.persistence) await this.persistence.save(this.events, this.ledger)
  }

  // ---------- 闸机流水 ----------

  /**
   * 接收闸机批次。(gate,seq) 识别重发；新流水触发相关支付标识整组重算。
   */
  async ingestGateBatch(batch) {
    const result = this.events.ingestBatch(batch)
    const affected = new Set(result.accepted.map(flow => flow.paymentRef))
    const recomputed = []
    for (const paymentRef of affected) {
      recomputed.push(...this._recomputePayment(paymentRef, {
        code: 'GATE_BATCH',
        message: `收到闸机批次 ${batch.batchId} 的补传流水，按认可通行时间重新识别`,
      }))
    }
    await this._persist()
    return {
      batchId: batch.batchId,
      accepted: result.accepted.map(flow => ({
        recordId: flow.recordId, gate: flow.gate, seq: flow.seq, paymentRef: flow.paymentRef,
      })),
      duplicates: result.duplicates.map(flow => ({
        gate: flow.gate, seq: flow.seq, resendCount: flow.resendCount,
      })),
      rejected: result.rejected,
      recomputedBills: recomputed.map(bill => ({
        billId: bill.billId, version: bill.version, state: bill.state,
      })),
    }
  }

  /** 确认原始流水（确认不改变识别，只锁证据；仍可按 recordId 回查）。 */
  async confirmFlow(gate, seq) {
    const flow = this.events.confirmFlow(gate, seq)
    await this._persist()
    return { recordId: flow.recordId, confirmed: true, confirmedAtMs: flow.confirmedAtMs }
  }

  // ---------- 设备校时 ----------

  /** 追加校时（只在本设备序号区间生效），随后重算受影响的支付标识。 */
  async addClockAdjustment(record) {
    const correction = this.events.addCorrection(record)
    const affected = new Set()
    for (const flow of this.events.listFlows()) {
      if (flow.gate === correction.gate &&
        flow.seq >= correction.firstSeq && flow.seq <= correction.lastSeq) {
        affected.add(flow.paymentRef)
      }
    }
    const recomputed = []
    for (const paymentRef of affected) {
      recomputed.push(...this._recomputePayment(paymentRef, {
        code: 'CLOCK_ADJUSTMENT',
        message: `设备校时 ${correction.id} 修正 ${correction.gate} 序号区间内的认可时间`,
      }))
    }
    await this._persist()
    return {
      correctionId: correction.id,
      affectedPaymentRefs: [...affected],
      recomputedBills: recomputed.map(bill => ({
        billId: bill.billId, version: bill.version, state: bill.state,
      })),
    }
  }

  // ---------- 外部手机账单 ----------

  async registerExternalCharge(command) {
    const record = this.ledger.registerExternalCharge(command)
    const bills = this._recomputePayment(record.paymentRef, {
      code: 'EXTERNAL_CHARGE',
      message: `登记手机账单外部扣款 ${record.externalRef}，重新摊配已收金额`,
    })
    await this._persist()
    return {
      externalRef: record.externalRef,
      fen: record.fen,
      recomputedBills: bills.map(bill => ({ billId: bill.billId, version: bill.version })),
    }
  }

  // ---------- 重算与锁账 ----------

  _recomputePayment(paymentRef, reason) {
    const dates = this._businessDatesFor(paymentRef)
    const bills = []
    for (const date of dates) {
      const recognition = recognize(paymentRef, date, this.events, this.fareBook)
      this._applyAdjudications(recognition)
      bills.push(this.ledger.recompute(recognition, reason))
    }
    return bills
  }

  /** 重算时回放客服对歧义的历史裁决，保证补传后结论不丢。 */
  _applyAdjudications(recognition) {
    const adjudications = this.ledger.listAdjudications(
      recognition.paymentRef, recognition.businessDate)
    for (const adjudication of adjudications) {
      const flag = recognition.ambiguityFlags.find(item => item.flagId === adjudication.flagId)
      if (!flag) continue
      if (adjudication.decision === 'LINK') {
        const target = adjudication.groupId
          ? recognition.linkedGroups.find(group =>
            group.groupId === adjudication.groupId &&
            flag.candidateGroupIds.includes(group.groupId))
          : recognition.linkedGroups.find(group =>
            flag.candidateGroupIds.includes(group.groupId))
        if (!target) continue
        target.state = 'LINKED'
        target.reasonCode = 'CS_ADJUDICATED_LINK'
        target.reason = `客服查证后确认联程（${adjudication.note || adjudication.flagId}）`
        target.adjudicated = true
        for (const trip of recognition.trips) {
          if (target.tripIds.includes(trip.tripId)) trip.linkedGroupId = target.groupId
        }
      } else {
        for (const group of recognition.linkedGroups) {
          if (flag.candidateGroupIds.includes(group.groupId)) {
            group.state = 'REJECTED'
            group.reasonCode = 'CS_ADJUDICATED_REJECT'
            group.reason = `客服查证后不成立联程，维持普通票价（${adjudication.note || adjudication.flagId}）`
            group.adjudicated = true
          }
        }
      }
      recognition.ambiguityFlags.splice(recognition.ambiguityFlags.indexOf(flag), 1)
    }
  }

  _businessDatesFor(paymentRef) {
    const dates = new Set()
    for (const flow of this.events.listFlows().filter(item => item.paymentRef === paymentRef)) {
      const corrections = this.events.correctionsFor(flow.gate, flow.seq, flow.batchId)
      dates.add(businessDate(accreditedAtMs(flow, corrections), this.fareBook.tz))
    }
    return [...dates].sort()
  }

  async lockBill(paymentRef, date, options = {}) {
    const bill = this.ledger.lock(paymentRef, date, options)
    await this._persist()
    return this._billView(bill)
  }

  /** 客服裁决联程歧义：确认联程或维持普通，之后整组重算。 */
  async resolveAmbiguity(paymentRef, date, { flagId, decision, groupId = null, note = '' }) {
    if (!['LINK', 'REJECT_LINK'].includes(decision)) {
      throw new ServiceError('decision 只能是 LINK 或 REJECT_LINK', 'INVALID_DECISION')
    }
    const recognition = recognize(paymentRef, date, this.events, this.fareBook)
    const flag = recognition.ambiguityFlags.find(item => item.flagId === flagId)
    if (!flag) {
      throw new ServiceError(`歧义标记 ${flagId} 不存在或已消除`, 'AMBIGUITY_NOT_FOUND')
    }
    if (decision === 'LINK') {
      const target = groupId
        ? recognition.linkedGroups.find(group => group.groupId === groupId &&
          group.state === 'WITHHELD' && flag.candidateGroupIds.includes(group.groupId))
        : recognition.linkedGroups.find(group =>
          flag.candidateGroupIds.includes(group.groupId))
      if (!target) throw new ServiceError('裁决指定的候选联程不存在', 'INVALID_GROUP')
    }
    this.ledger.recordAdjudication(paymentRef, date, flagId, decision, { groupId, note })
    const bills = this._recomputePayment(paymentRef, {
      code: 'CS_ADJUDICATION',
      message: `客服对联程歧义 ${flagId} 作出 ${decision} 裁决`,
    })
    await this._persist()
    return this._billView(bills.find(bill => bill.businessDate === date) ?? bills[0])
  }

  // ---------- 退款与差额 ----------

  async dispatchDueRefunds(paymentRef, date, channel) {
    const claims = this.ledger.listRefunds(paymentRef, date)
      .filter(claim => claim.state === REFUND_STATE.PLANNED)
    const dispatched = []
    for (const claim of claims) {
      dispatched.push(await this.ledger.dispatchRefund(claim.claimId, channel))
    }
    await this._persist()
    return dispatched.map(claim => ({
      claimId: claim.claimId, fen: claim.fen, state: claim.state, channelRef: claim.channelRef,
    }))
  }

  async syncRefund(claimId, channel) {
    const claim = await this.ledger.syncRefund(claimId, channel)
    await this._persist()
    return this._refundView(claim)
  }

  /**
   * 设备更正撤掉优惠：对在途旧退款先查明能否撤回。
   * - PLANNED/REFUNDING：尝试撤回；
   * - PAID：无法撤回，直接留客服复核（已退金额不能再向乘客扣回）；
   * - 运营方差额不受影响，仍按当前核准结果处理（重算时已生成）。
   */
  async handleDiscountRemoved(paymentRef, date, channel) {
    const outcomes = []
    for (const claim of this.ledger.listRefunds(paymentRef, date)) {
      if ([REFUND_STATE.REFUNDING, REFUND_STATE.PLANNED].includes(claim.state)) {
        outcomes.push(await this.ledger.attemptCancelRefund(claim.claimId, channel))
      } else if (claim.state === REFUND_STATE.PAID) {
        const result = await this.ledger.attemptCancelRefund(claim.claimId, channel)
        outcomes.push(result)
      }
    }
    await this._persist()
    return outcomes.map(({ cancelled, claim }) => ({
      claimId: claim.claimId, cancelled, state: claim.state,
    }))
  }

  async acknowledgeShareAdjustment(voucherId, ack) {
    const voucher = this.ledger.syncShareAdjustment(voucherId, ack)
    await this._persist()
    return { voucherId: voucher.voucherId, state: voucher.state, deltaFen: voucher.deltaFen }
  }

  async closeShareBatch(shareBatchId) {
    const result = this.ledger.closeShareBatch(shareBatchId)
    await this._persist()
    return result
  }

  // ---------- 查询视图 ----------

  passengerView(paymentRef, date) {
    const bill = this.ledger.currentBill(paymentRef, date)
    if (!bill) throw new ServiceError(`账单 ${paymentRef} ${date} 不存在`, 'BILL_NOT_FOUND')
    const refunds = this.ledger.listRefunds(paymentRef, date)
    const refundedFen = refunds
      .filter(claim => claim.state === REFUND_STATE.PAID)
      .reduce((acc, claim) => acc + (claim.paidFen || claim.fen), 0)
    const inFlightFen = refunds
      .filter(claim => claim.state === REFUND_STATE.REFUNDING)
      .reduce((acc, claim) => acc + claim.fen, 0)
    return {
      billId: bill.billId,
      state: bill.state,
      businessDate: bill.businessDate,
      lines: bill.lines.map(line => ({
        kind: line.kind,
        stations: line.stations,
        chargeFen: line.chargeFen,
        reasonCode: line.reasonCode,
        reason: line.reason,
      })),
      totalDueFen: bill.totals.chargeFen,
      refundedFen,
      refundInFlightFen: inFlightFen,
      reviewMarks: this.ledger.listReviewMarks(paymentRef).map(mark => ({
        reasonCode: mark.reasonCode, reason: mark.reason,
      })),
    }
  }

  /**
   * 客服视图：当前适用行程、实际已退、未到账笔数、历史结算差异原因。
   */
  csView(paymentRef, date) {
    const history = this.ledger.billHistory(paymentRef, date)
    if (!history.length) {
      throw new ServiceError(`账单 ${paymentRef} ${date} 不存在`, 'BILL_NOT_FOUND')
    }
    const current = history[history.length - 1]
    const refunds = this.ledger.listRefunds(paymentRef, date)
    const adjustments = this.ledger.listShareAdjustments(paymentRef, date)
    const charges = this.ledger.listCharges(paymentRef, date)
    const shares = this.ledger.listShares(paymentRef, date)

    return {
      paymentRef,
      businessDate: date,
      currentBill: this._billView(current),
      history: history.map(bill => ({
        version: bill.version,
        state: bill.state,
        totalFen: bill.totals.chargeFen,
        reason: bill.reason,
        computedAtMs: bill.computedAtMs,
      })),
      rawFlows: this.events.listFlows()
        .filter(flow => flow.paymentRef === paymentRef)
        .map(flow => {
          const corrections = this.events.correctionsFor(flow.gate, flow.seq, flow.batchId)
          return {
            recordId: flow.recordId,
            gate: flow.gate,
            seq: flow.seq,
            batchId: flow.batchId,
            station: flow.station,
            direction: flow.direction,
            rawAt: flow.rawAt,
            accreditedAt: new Date(
              accreditedAtMs(flow, corrections)).toISOString(),
            correctionIds: corrections.map(item => item.id),
            confirmed: flow.confirmed,
            resendCount: flow.resendCount,
          }
        }),
      charges: charges.map(voucher => ({
        voucherId: voucher.voucherId, fen: voucher.fen, basis: voucher.basis,
        lineId: voucher.lineId, immutable: voucher.immutable,
      })),
      shares: shares.map(voucher => ({
        voucherId: voucher.voucherId, operator: voucher.operator, fen: voucher.fen,
        basis: voucher.basis, closed: voucher.closed, shareBatchId: voucher.shareBatchId,
      })),
      refunds: refunds.map(claim => this._refundView(claim)),
      refundSummary: {
        paidFen: refunds.filter(c => c.state === REFUND_STATE.PAID)
          .reduce((acc, c) => acc + (c.paidFen || c.fen), 0),
        inFlightFen: refunds.filter(c => c.state === REFUND_STATE.REFUNDING)
          .reduce((acc, c) => acc + c.fen, 0),
        pendingFen: refunds.filter(c => c.state === REFUND_STATE.PLANNED)
          .reduce((acc, c) => acc + c.fen, 0),
        notArrivedClaims: refunds
          .filter(c => [REFUND_STATE.REFUNDING, REFUND_STATE.PLANNED].includes(c.state))
          .map(c => ({ claimId: c.claimId, fen: c.fen, state: c.state, channelRef: c.channelRef })),
      },
      shareAdjustments: adjustments.map(voucher => ({
        voucherId: voucher.voucherId,
        operator: voucher.operator,
        deltaFen: voucher.deltaFen,
        state: voucher.state,
        reason: voucher.reason,
      })),
      reviewMarks: this.ledger.listReviewMarks(paymentRef),
      settlementDifferenceNote: history.length > 1
        ? this._differenceNote(history, adjustments)
        : null,
    }
  }

  _differenceNote(history, adjustments) {
    const first = history[0]
    const current = history[history.length - 1]
    return {
      firstVersionTotalFen: first.totals.chargeFen,
      currentVersionTotalFen: current.totals.chargeFen,
      whyDifferent: history.slice(1).map(bill => `${bill.version}: ${bill.reason.message}`),
      operatorAdjustments: adjustments.map(a => `${a.operator} ${a.deltaFen} 分（${a.reason}）`),
    }
  }

  _billView(bill) {
    return {
      billId: bill.billId,
      paymentRef: bill.paymentRef,
      businessDate: bill.businessDate,
      version: bill.version,
      state: bill.state,
      totals: bill.totals,
      lines: bill.lines.map(line => ({ ...line })),
      reason: bill.reason,
      lockedAtMs: bill.lockedAtMs,
    }
  }

  _refundView(claim) {
    return {
      claimId: claim.claimId,
      fen: claim.fen,
      state: claim.state,
      paidFen: claim.paidFen,
      channelRef: claim.channelRef,
      reasonCode: claim.reasonCode,
      reason: claim.reason,
      updatedAtMs: claim.updatedAtMs,
      history: claim.history,
    }
  }

  listBills() {
    return recognizeAll(this.events, this.fareBook)
      .map(recognition => this.ledger.currentBill(recognition.paymentRef, recognition.businessDate))
      .filter(Boolean)
      .map(bill => this._billView(bill))
  }
}

