// HTTP 适配层：把业务服务暴露为 JSON API。
// 错误统一为 { error: { code, message, details } }，便于乘客系统与运营方对接。

import { createServer } from 'node:http'
import { ServiceError } from '../application/metro-service.mjs'
import { LedgerError } from '../domain/ledger.mjs'
import { EventError } from '../domain/events.mjs'
import { FareError } from '../domain/fares.mjs'
import { ClockError } from '../domain/clock.mjs'
import { ChannelError } from '../infrastructure/channel.mjs'
import { PersistenceError } from '../infrastructure/persistence.mjs'

const STATUS_BY_CODE = {
  BATCH_INVALID: 422,
  EVENT_INVALID: 422,
  CLOCK_INVALID: 422,
  CLOCK_DUPLICATE: 409,
  FLOW_NOT_FOUND: 404,
  FARE_NOT_FOUND: 422,
  FARE_INVALID: 422,
  FARE_SHARE_MISMATCH: 422,
  STATION_UNKNOWN: 422,
  BILL_NOT_FOUND: 404,
  BILL_HAS_PENDING: 409,
  AMBIGUITY_NOT_FOUND: 404,
  INVALID_DECISION: 422,
  INVALID_GROUP: 422,
  REFUND_NOT_FOUND: 404,
  ADJUSTMENT_NOT_FOUND: 404,
  EXTERNAL_DUPLICATE: 409,
  CHANNEL_UNAVAILABLE: 502,
  CHANNEL_REJECTED: 502,
  CHANNEL_BAD_RESPONSE: 502,
  CHANNEL_CONFIG: 500,
  PERSISTENCE_ERROR: 500,
}

function errorStatus(error) {
  return STATUS_BY_CODE[error.code] ?? 400
}

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 1024 * 1024) {
      const error = new ServiceError('请求体超过 1MB', 'REQUEST_TOO_LARGE')
      error.status = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new ServiceError('请求体不是合法 JSON', 'JSON_INVALID')
    error.status = 422
    throw error
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

export function createHttpServer({ service, channel }) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname
    try {
      // 健康检查
      if (req.method === 'GET' && path === '/health') {
        return send(res, 200, { ok: true })
      }

      // 闸机批次：POST /gate-batches
      if (req.method === 'POST' && path === '/gate-batches') {
        const body = await readJson(req)
        return send(res, 202, await service.ingestGateBatch(body))
      }

      // 校时：POST /clock-adjustments
      if (req.method === 'POST' && path === '/clock-adjustments') {
        const body = await readJson(req)
        return send(res, 202, await service.addClockAdjustment(body))
      }

      // 确认原始流水：POST /flows/confirm
      if (req.method === 'POST' && path === '/flows/confirm') {
        const body = await readJson(req)
        return send(res, 200, await service.confirmFlow(body.gate, body.seq))
      }

      // 外部手机账单扣款：POST /external-charges
      if (req.method === 'POST' && path === '/external-charges') {
        const body = await readJson(req)
        return send(res, 202, await service.registerExternalCharge(body))
      }

      // 锁账：POST /bills/:paymentRef/:date/lock
      let match = path.match(/^\/bills\/([^/]+)\/([^/]+)\/lock$/)
      if (req.method === 'POST' && match) {
        const body = await readJson(req)
        const bill = await service.lockBill(decodeURIComponent(match[1]), match[2], body)
        return send(res, 200, bill)
      }

      // 客服裁决：POST /bills/:paymentRef/:date/adjudications
      match = path.match(/^\/bills\/([^/]+)\/([^/]+)\/adjudications$/)
      if (req.method === 'POST' && match) {
        const body = await readJson(req)
        const bill = await service.resolveAmbiguity(
          decodeURIComponent(match[1]), match[2], body)
        return send(res, 200, bill)
      }

      // 发送到期退款：POST /bills/:paymentRef/:date/refunds/dispatch
      match = path.match(/^\/bills\/([^/]+)\/([^/]+)\/refunds\/dispatch$/)
      if (req.method === 'POST' && match) {
        const result = await service.dispatchDueRefunds(
          decodeURIComponent(match[1]), match[2], channel)
        return send(res, 202, { dispatched: result })
      }

      // 同步单条退款回执：POST /refunds/:claimId/sync
      match = path.match(/^\/refunds\/([^/]+)\/sync$/)
      if (req.method === 'POST' && match) {
        const result = await service.syncRefund(decodeURIComponent(match[1]), channel)
        return send(res, 200, result)
      }

      // 优惠撤销处理在途退款：POST /bills/:paymentRef/:date/discount-removed
      match = path.match(/^\/bills\/([^/]+)\/([^/]+)\/discount-removed$/)
      if (req.method === 'POST' && match) {
        const result = await service.handleDiscountRemoved(
          decodeURIComponent(match[1]), match[2], channel)
        return send(res, 200, { refundOutcomes: result })
      }

      // 差额回执：POST /share-adjustments/:voucherId/ack
      match = path.match(/^\/share-adjustments\/([^/]+)\/ack$/)
      if (req.method === 'POST' && match) {
        const body = await readJson(req)
        const result = await service.acknowledgeShareAdjustment(decodeURIComponent(match[1]), body)
        return send(res, 200, result)
      }

      // 分成账批关账：POST /share-batches/:batchId/close
      match = path.match(/^\/share-batches\/([^/]+)\/close$/)
      if (req.method === 'POST' && match) {
        const result = await service.closeShareBatch(decodeURIComponent(match[1]))
        return send(res, 200, result)
      }

      // 乘客账单视图：GET /passengers/:paymentRef/bills/:date
      match = path.match(/^\/passengers\/([^/]+)\/bills\/([^/]+)$/)
      if (req.method === 'GET' && match) {
        const view = service.passengerView(decodeURIComponent(match[1]), match[2])
        return send(res, 200, view)
      }

      // 客服视图：GET /cs/passengers/:paymentRef/bills/:date
      match = path.match(/^\/cs\/passengers\/([^/]+)\/bills\/([^/]+)$/)
      if (req.method === 'GET' && match) {
        const view = service.csView(decodeURIComponent(match[1]), match[2])
        return send(res, 200, view)
      }

      // 全部账单：GET /bills
      if (req.method === 'GET' && path === '/bills') {
        return send(res, 200, { bills: service.listBills() })
      }

      return send(res, 404, { error: { code: 'NOT_FOUND', message: `未知路径 ${path}` } })
    } catch (error) {
      if (error instanceof ServiceError || error instanceof LedgerError ||
        error instanceof EventError || error instanceof FareError ||
        error instanceof ClockError || error instanceof ChannelError ||
        error instanceof PersistenceError) {
        return send(res, error.status ?? errorStatus(error), {
          error: { code: error.code, message: error.message, details: error.details ?? null },
        })
      }
      return send(res, 500, {
        error: { code: 'INTERNAL', message: error.message ?? '内部错误' },
      })
    }
  })
}
