// 支付渠道适配。
// 关键语义：POST /refunds 的 202/queued 只表示“渠道已收件”，
// 款项是否真正到账必须以 GET /refunds/{ref} 的 paid 回执为准；
// 同 claimId 重送不得产生第二笔退款。
// 差额回执与支付回执各自延迟，因此适配层把“发请求”和“查状态”拆成独立方法。

export class ChannelError extends Error {
  constructor(message, code = 'CHANNEL_ERROR', cause = null) {
    super(message)
    this.name = 'ChannelError'
    this.code = code
    this.cause = cause
  }
}

export class HttpPartnerChannel {
  constructor({ baseUrl, fetchImpl = fetch, timeoutMs = 5000 } = {}) {
    if (!baseUrl) throw new ChannelError('缺少渠道 baseUrl', 'CHANNEL_CONFIG')
    this.baseUrl = baseUrl.replace(/\/$/, '')
    this.fetchImpl = fetchImpl
    this.timeoutMs = timeoutMs
  }

  async _request(method, path, body = undefined) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response
    try {
      response = await this.fetchImpl(this.baseUrl + path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      throw new ChannelError(`渠道请求失败 ${method} ${path}`, 'CHANNEL_UNAVAILABLE', error)
    } finally {
      clearTimeout(timer)
    }
    let payload = null
    const text = await response.text()
    if (text) {
      try {
        payload = JSON.parse(text)
      } catch (error) {
        throw new ChannelError(`渠道响应不是 JSON: ${text}`, 'CHANNEL_BAD_RESPONSE', error)
      }
    }
    if (response.status >= 400) {
      throw new ChannelError(
        `渠道返回 ${response.status}: ${payload?.error ?? text}`, 'CHANNEL_REJECTED')
    }
    return { status: response.status, payload }
  }

  /** 发起退款；202/200 都只代表收件，state=queued 不代表到账。 */
  async requestRefund({ claimId, paymentRef, fen }) {
    const { payload } = await this._request('POST', '/refunds', {
      claimId,
      paymentRef,
      fen,
    })
    return { ref: payload.ref, state: payload.state, accepted: true }
  }

  async fetchRefund(ref) {
    const { payload } = await this._request('GET', `/refunds/${encodeURIComponent(ref)}`)
    return payload
  }

  /**
   * 尝试撤回到途退款。对接方未提供撤回路径时显式返回不可撤回，
   * 由上层转客服（绝不自行对乘客再扣款）。
   */
  async cancelRefund(ref, { claimId }) {
    try {
      const { payload } = await this._request('POST', `/refunds/${encodeURIComponent(ref)}/cancel`, {
        claimId,
      })
      return { cancelled: Boolean(payload.cancelled), note: payload.note ?? null }
    } catch (error) {
      if (error.code === 'CHANNEL_REJECTED') {
        return { cancelled: false, note: '渠道不支持在线撤回，转客服查证' }
      }
      throw error
    }
  }

  /** 读取运营方分成账批（closed 表示原分成只读）。 */
  async fetchShareBatch(batchId) {
    const { payload } = await this._request('GET', `/shares/${encodeURIComponent(batchId)}`)
    return payload
  }
}

/**
 * 内存渠道：单元测试用。可预设回执队列模拟“收件后延迟到账”，
 * 并记录所有请求用于断言幂等与金额。
 */
export class InMemoryChannel {
  constructor() {
    this.refundRequests = new Map() // claimId -> 请求
    this.refsByClaim = new Map()
    this.statusQueues = new Map() // ref -> [status,...]
    this.cancels = []
    this._refSeq = 0
  }

  queueRefundStatus(ref, statuses) {
    this.statusQueues.set(ref, [...statuses])
  }

  requestRefund({ claimId, paymentRef, fen }) {
    const existing = this.refundRequests.get(claimId)
    if (existing) {
      // 同 claimId 幂等：返回同一渠道引用，不产生第二笔
      return Promise.resolve({ ref: this.refsByClaim.get(claimId), state: 'queued', accepted: true, duplicate: true })
    }
    this._refSeq += 1
    const ref = `R${this._refSeq}`
    this.refundRequests.set(claimId, { claimId, paymentRef, fen, atMs: Date.now() })
    this.refsByClaim.set(claimId, ref)
    if (!this.statusQueues.has(ref)) this.statusQueues.set(ref, [{ state: 'queued' }])
    return Promise.resolve({ ref, state: 'queued', accepted: true, duplicate: false })
  }

  fetchRefund(ref) {
    const queue = this.statusQueues.get(ref) ?? [{ state: 'queued' }]
    const status = queue.length > 1 ? queue.shift() : queue[0]
    return Promise.resolve({ ...status })
  }

  cancelRefund(ref, { claimId }) {
    this.cancels.push({ ref, claimId, atMs: Date.now() })
    const queue = this.statusQueues.get(ref) ?? []
    const current = queue[0]?.state ?? 'queued'
    if (current === 'paid') {
      return Promise.resolve({ cancelled: false, note: '款项已到账，无法撤回' })
    }
    queue.unshift({ state: 'cancelled' })
    return Promise.resolve({ cancelled: true, note: '渠道撤回成功' })
  }
}
